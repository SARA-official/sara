import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EmailGateSettingsRevisionConflictError } from '../services/EmailGateSettingsMutationService'
import { ValidationError } from '../utils/errors'

import { inboundEmailSettingsRoutes } from './settings-inbound-email'

// vi.hoisted rather than top-level `await import(...)`: dynamic imports at module scope are a
// TS1378 error that only tsconfig.tests.json and CI can see, and a mock factory cannot close over
// a plain const declared below it.
const { authState, presentation, rules, expert, authority, CursorError } = vi.hoisted(() => {
  class CursorError extends Error {
    readonly code = 'INBOUND_EMAIL_INVALID_CURSOR'
    readonly statusCode = 400
    constructor(message = 'The pagination cursor is not valid') {
      super(message)
      this.name = 'InboundEmailCursorError'
    }
  }
  return {
    authState: { userId: 'user-1', tenantId: 'tenant-1' } as {
      userId?: string
      tenantId?: string
    },
    presentation: { getSummary: vi.fn(), listMessages: vi.fn(), getMessageDetail: vi.fn() },
    rules: { getRules: vi.fn(), patchRules: vi.fn(), simulate: vi.fn() },
    expert: { getSettings: vi.fn(), patchSettings: vi.fn() },
    authority: { getView: vi.fn(), update: vi.fn() },
    CursorError,
  }
})

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.user = authState.userId
      ? ({ id: authState.userId, tenant_id: authState.tenantId } as FastifyRequest['user'])
      : undefined
    request.tenantId = authState.tenantId
  },
}))

vi.mock('../services/AuthorityDeliveryPolicyService', async importOriginal => {
  const original = await importOriginal<typeof import('../services/AuthorityDeliveryPolicyService')>()
  return { ...original, AuthorityDeliveryPolicyService: vi.fn(() => authority) }
})

vi.mock('../services/InboundEmailPresentationService', () => ({
  inboundEmailPresentationService: presentation,
  InboundEmailCursorError: CursorError,
}))

vi.mock('../services/InboundEmailRulesService', () => ({
  inboundEmailRulesService: rules,
}))

vi.mock('../services/InboundEmailExpertSettingsService', () => ({
  inboundEmailExpertSettingsService: expert,
}))

const InboundEmailCursorError = CursorError

async function buildApp() {
  const app = Fastify()
  app.decorateRequest('user', undefined)
  app.decorateRequest('tenantId', undefined)
  await app.register(inboundEmailSettingsRoutes, { prefix: '' })
  return app
}

describe('inboundEmailSettingsRoutes', () => {
  let app: Awaited<ReturnType<typeof buildApp>>

  beforeEach(async () => {
    vi.clearAllMocks()
    authState.userId = 'user-1'
    authState.tenantId = 'tenant-1'
    app = await buildApp()
  })

  afterEach(async () => {
    await app.close()
  })

  it('scopes every read to the authenticated mailbox owner', async () => {
    presentation.getSummary.mockResolvedValue({ schema: 'sara.inbound-email-summary.v1' })

    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/summary?window=30d',
    })

    expect(result.statusCode).toBe(200)
    expect(presentation.getSummary).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      window: '30d',
    })
  })

  it('defaults the window rather than reading an unbounded history', async () => {
    presentation.listMessages.mockResolvedValue({ schema: 'sara.inbound-email-messages.v1' })

    await app.inject({ method: 'GET', url: '/api/users/settings/inbound-email/messages' })

    const call = presentation.listMessages.mock.calls.at(0)?.at(0) as
      | { window: string; limit: number }
      | undefined
    expect(call?.window).toBe('7d')
    expect(call?.limit).toBe(25)
  })

  it('rejects a window the contract does not define', async () => {
    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/summary?window=all',
    })

    expect(result.statusCode).toBe(400)
    expect(presentation.getSummary).not.toHaveBeenCalled()
  })

  it('rejects a limit above the contract maximum instead of silently clamping it', async () => {
    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/messages?limit=5000',
    })

    expect(result.statusCode).toBe(400)
    expect(presentation.listMessages).not.toHaveBeenCalled()
  })

  it('answers a cursor the client cannot have produced with 400, not 500', async () => {
    presentation.listMessages.mockRejectedValue(new InboundEmailCursorError())

    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/messages?cursor=not-a-cursor',
    })

    expect(result.statusCode).toBe(400)
    expect(result.json().code).toBe('INBOUND_EMAIL_INVALID_CURSOR')
  })

  it('returns 404 for a message that does not belong to this mailbox owner', async () => {
    presentation.getMessageDetail.mockResolvedValue(null)

    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/messages/email-9',
    })

    expect(result.statusCode).toBe(404)
  })

  it('never leaks an unlabelled failure to the client', async () => {
    presentation.getMessageDetail.mockRejectedValue(new Error('relation "hats" does not exist'))

    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/messages/email-9',
    })

    expect(result.statusCode).toBe(500)
    expect(result.body).not.toContain('relation')
  })

  it('requires an authenticated mailbox owner on every route', async () => {
    authState.userId = undefined
    authState.tenantId = undefined
    const unauthenticated = await buildApp()

    for (const [method, url] of [
      ['GET', '/api/users/settings/inbound-email/summary'],
      ['GET', '/api/users/settings/inbound-email/messages'],
      ['GET', '/api/users/settings/inbound-email/messages/email-1'],
      ['GET', '/api/users/settings/inbound-email/expert'],
      ['PATCH', '/api/users/settings/inbound-email/expert'],
      ['GET', '/api/users/settings/inbound-email/rules'],
      ['PATCH', '/api/users/settings/inbound-email/rules'],
      ['POST', '/api/users/settings/inbound-email/rules/simulate'],
    ] as const) {
      const result = await unauthenticated.inject({ method, url, payload: {} })
      expect(result.statusCode, `${method} ${url}`).toBe(401)
    }

    await unauthenticated.close()
  })

  it('scopes the aggregate expert settings read to the authenticated mailbox owner', async () => {
    expert.getSettings.mockResolvedValue({ schema: 'sara.inbound-email-expert-settings.v1' })

    const result = await app.inject({
      method: 'GET',
      url: '/api/users/settings/inbound-email/expert',
    })

    expect(result.statusCode).toBe(200)
    expect(expert.getSettings).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
    })
  })

  it('passes one validated lane patch with its opaque expected revision', async () => {
    expert.patchSettings.mockResolvedValue({
      schema: 'sara.inbound-email-expert-settings.v1',
      lane: { lane: 'intake' },
    })

    const result = await app.inject({
      method: 'PATCH',
      url: '/api/users/settings/inbound-email/expert',
      payload: {
        lane: 'intake',
        expected_revision: 'current-config-hash',
        changes: { processing_lookback_days: 30 },
      },
    })

    expect(result.statusCode).toBe(200)
    expect(expert.patchSettings).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      request: {
        lane: 'intake',
        expected_revision: 'current-config-hash',
        changes: { processing_lookback_days: 30 },
      },
    })
  })

  it.each([
    ['an empty dirty-field set', { lane: 'intake', changes: {} }],
    ['a response-only key', { lane: 'rating', changes: { config_version: 'replacement' } }],
  ])('rejects %s before calling the expert settings service', async (_label, candidate) => {
    const result = await app.inject({
      method: 'PATCH',
      url: '/api/users/settings/inbound-email/expert',
      payload: { expected_revision: 'current-config-hash', ...candidate },
    })

    expect(result.statusCode).toBe(400)
    expect(expert.patchSettings).not.toHaveBeenCalled()
  })

  it('returns a stale expert settings revision as 409', async () => {
    expert.patchSettings.mockRejectedValue(
      new EmailGateSettingsRevisionConflictError('current-config-hash')
    )

    const result = await app.inject({
      method: 'PATCH',
      url: '/api/users/settings/inbound-email/expert',
      payload: {
        lane: 'rating',
        expected_revision: 'stale-config-hash',
        changes: { exclusion_penalty_weight: 0.4 },
      },
    })

    expect(result.statusCode).toBe(409)
    expect(result.json()).toMatchObject({ code: 'INBOUND_EMAIL_EXPERT_SETTINGS_STALE' })
  })

  it('maps a selected-mailbox merged-state validation failure to 400', async () => {
    expert.patchSettings.mockRejectedValue(
      new ValidationError('A selected sent-reference mailbox requires a valid mailbox UUID.')
    )

    const result = await app.inject({
      method: 'PATCH',
      url: '/api/users/settings/inbound-email/expert',
      payload: {
        lane: 'rating',
        expected_revision: 'current-config-hash',
        changes: {
          sent_reference_mailbox_mode: 'selected',
          sent_reference_mailbox_id: null,
        },
      },
    })

    expect(result.statusCode).toBe(400)
    expect(result.json()).toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('passes the patch through untouched so the service can reject unknown keys', async () => {
    rules.patchRules.mockResolvedValue({ schema: 'sara.inbound-email-rules.v1' })

    await app.inject({
      method: 'PATCH',
      url: '/api/users/settings/inbound-email/rules',
      payload: { blocking: { trust_drop_threshold: 20 }, preview_limit: 999 },
    })

    const call = rules.patchRules.mock.calls.at(0)?.at(0) as { patch: unknown } | undefined
    expect(call?.patch).toEqual({ blocking: { trust_drop_threshold: 20 }, preview_limit: 999 })
  })

  it('surfaces a rejected patch as 400 with its code', async () => {
    rules.patchRules.mockRejectedValue(new ValidationError('Unknown rule key: preview_limit'))

    const result = await app.inject({
      method: 'PATCH',
      url: '/api/users/settings/inbound-email/rules',
      payload: { preview_limit: 999 },
    })

    expect(result.statusCode).toBe(400)
    expect(result.json().code).toBe('VALIDATION_ERROR')
  })

  it('simulates without writing and forwards the sample bounds', async () => {
    rules.simulate.mockResolvedValue({ schema: 'sara.inbound-email-simulation.v1' })

    const result = await app.inject({
      method: 'POST',
      url: '/api/users/settings/inbound-email/rules/simulate',
      payload: { rules: { blocking: { trust_drop_threshold: 20 } }, sample_size: 5 },
    })

    expect(result.statusCode).toBe(200)
    expect(rules.simulate).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      patch: { blocking: { trust_drop_threshold: 20 } },
      draftSettings: undefined,
      window: '7d',
      sampleSize: 5,
      cursor: undefined,
      draftFingerprint: undefined,
    })
    expect(rules.patchRules).not.toHaveBeenCalled()
  })

  it('forwards a cursor-bound Expert draft to the canonical simulator', async () => {
    rules.simulate.mockResolvedValue({ schema: 'sara.inbound-email-simulation.v1' })
    const fingerprint = 'a'.repeat(64)

    const result = await app.inject({
      method: 'POST',
      url: '/api/users/settings/inbound-email/rules/simulate',
      payload: {
        draft_settings: { intake: { trust_drop_threshold: 21 } },
        sample_size: 25,
        cursor: 'opaque-page',
        draft_fingerprint: fingerprint,
      },
    })

    expect(result.statusCode).toBe(200)
    expect(rules.simulate).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      patch: undefined,
      draftSettings: { intake: { trust_drop_threshold: 21 } },
      window: '7d',
      sampleSize: 25,
      cursor: 'opaque-page',
      draftFingerprint: fingerprint,
    })
  })

  it('rejects a simulation sample above the contract maximum', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/api/users/settings/inbound-email/rules/simulate',
      payload: { rules: {}, sample_size: 5000 },
    })

    expect(result.statusCode).toBe(400)
    expect(rules.simulate).not.toHaveBeenCalled()
  })
})


describe('authority delivery settings identity and validation', () => {
  let app: Awaited<ReturnType<typeof buildApp>>
  const view = { senders: [], defaults: ['fixture61@example.invalid'], revision: 'a'.repeat(64) }
  beforeEach(async () => {
    vi.clearAllMocks()
    authState.userId = 'owner'; authState.tenantId = 'resolved-tenant'
    authority.getView.mockResolvedValue(view); authority.update.mockResolvedValue(view)
    app = await buildApp()
  })
  afterEach(async () => { await app.close() })
  it('returns the effective saved list and permits removing all senders for the server identity only', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/users/settings/inbound-email/authority-delivery' })).json()).toEqual(view)
    const result = await app.inject({ method: 'PATCH', url: '/api/users/settings/inbound-email/authority-delivery',
      payload: { senders: [], expected_revision: view.revision } })
    expect(result.statusCode).toBe(200)
    expect(authority.getView).toHaveBeenCalledWith({ tenantId: 'resolved-tenant', userId: 'owner' })
    expect(authority.update).toHaveBeenCalledWith({ tenantId: 'resolved-tenant', userId: 'owner' }, [], view.revision)
  })
  it('rejects client-supplied identity, invalid senders and unauthenticated access before persistence', async () => {
    for (const payload of [
      { senders: [], expected_revision: view.revision, tenantId: 'other' },
      { senders: ['invalid'], expected_revision: view.revision },
      { senders: [] },
    ]) expect((await app.inject({ method: 'PATCH', url: '/api/users/settings/inbound-email/authority-delivery', payload })).statusCode).toBe(400)
    expect(authority.update).not.toHaveBeenCalled()
    authState.userId = undefined
    expect((await app.inject({ method: 'GET', url: '/api/users/settings/inbound-email/authority-delivery' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PATCH', url: '/api/users/settings/inbound-email/authority-delivery', payload: { senders: [], expected_revision: view.revision } })).statusCode).toBe(401)
    expect(authority.getView).not.toHaveBeenCalled()
  })
  it('surfaces stale revision as conflict without replacing the saved list', async () => {
    authority.update.mockRejectedValue(new EmailGateSettingsRevisionConflictError('b'.repeat(64)))
    expect((await app.inject({ method: 'PATCH', url: '/api/users/settings/inbound-email/authority-delivery',
      payload: { senders: [], expected_revision: view.revision } })).statusCode).toBe(409)
  })
})
