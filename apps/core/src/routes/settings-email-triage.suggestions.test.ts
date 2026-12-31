import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.hoisted rather than a top-level dynamic import: TS1378 in tsconfig.tests.json, and a mock
// factory cannot close over a const declared below it.
const { authState, policyService, triageService } = vi.hoisted(() => ({
  authState: { userId: 'user-1', tenantId: 'tenant-1' } as {
    userId?: string
    tenantId?: string
  },
  policyService: {
    listSuggestionBacklog: vi.fn(),
    reviewSuggestions: vi.fn(),
    listSuggestions: vi.fn(),
    backfillSuggestionsFromInbox: vi.fn(),
  },
  triageService: {
    getEffectiveSettings: vi.fn(),
    getDefaultSettings: vi.fn(() => ({})),
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.user = authState.userId
      ? ({ id: authState.userId, tenant_id: authState.tenantId } as FastifyRequest['user'])
      : undefined
    request.tenantId = authState.tenantId
  },
}))

// Keep unrelated preview and M7 dependencies out of the route fixture. The database guard below
// remains active for the suggestion endpoints.
vi.mock('../db/repositories/emailMessage', () => ({}))
vi.mock('../services/EmailMessageRawService', () => ({}))
vi.mock('../services/emailTriageM7', async () => ({
  emailM7SettingsPatchSchema: (await import('zod')).z.object({}),
}))
vi.mock('./runTestProvenance', () => ({}))

vi.mock('../services/EmailSenderPolicyService', () => ({
  emailSenderPolicyService: policyService,
}))

vi.mock('../services/EmailTriageService', () => ({
  emailTriageService: triageService,
}))

vi.mock('../config/database', () => ({
  getDatabase: () => {
    throw new Error('These route tests must not touch the database')
  },
}))

import { emailTriageSettingsRoutes } from './settings-email-triage'

const BACKLOG_URL = '/api/users/settings/email-triage/sender-policy-suggestions/backlog'
const REVIEW_URL = '/api/users/settings/email-triage/sender-policy-suggestions/review'

function backlogRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    sender_email_norm: 'fixture386@example.invalid',
    sender_display: null,
    domain_norm: 'studio.example',
    suggested_action: 'deny',
    status: 'pending',
    origin: 'llm_classification',
    ai_category: 'newsletter',
    ai_intent: 'marketing',
    ai_confidence: 0.9,
    ai_reasoning: 'Automated platform notification.',
    sample_subject: 'Daily digest',
    message_count: 1424,
    domain_message_count: 1424,
    created_at: '2026-02-19T00:00:00.000Z',
    ...overrides,
  }
}

async function buildApp() {
  const app = Fastify()
  app.decorateRequest('user', undefined)
  app.decorateRequest('tenantId', undefined)
  await app.register(emailTriageSettingsRoutes, { prefix: '' })
  return app
}

describe('sender policy suggestion backlog routes', () => {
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

  it('lists the backlog scoped to the authenticated tenant', async () => {
    policyService.listSuggestionBacklog.mockResolvedValue({
      suggestions: [backlogRow()],
      pagination: { page: 1, page_size: 50, total: 468, total_pages: 10 },
      status_counts: { pending: 468, approved: 34, rejected: 10 },
    })

    const result = await app.inject({ method: 'GET', url: `${BACKLOG_URL}?page=2&page_size=25` })

    expect(result.statusCode).toBe(200)
    expect(policyService.listSuggestionBacklog).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      status: undefined,
      page: 2,
      pageSize: 25,
    })
    const body = result.json()
    expect(body.suggestions[0].message_count).toBe(1424)
    expect(body.suggestions[0].origin).toBe('llm_classification')
    expect(typeof body.generated_at).toBe('string')
  })

  it('uses the signed-in member even when the query names another reader', async () => {
    authState.userId = 'colleague'
    for (const suffix of ['', '/backlog']) {
      const result = await app.inject({
        method: 'GET', url: `${BACKLOG_URL.replace('/backlog', suffix)}?userId=owner&user_id=owner`,
      })
      expect(result.statusCode).toBe(200)
      expect(suffix ? policyService.listSuggestionBacklog : policyService.listSuggestions)
        .toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', userId: 'colleague' }))
    }
  })

  it('passes an explicit status through', async () => {
    policyService.listSuggestionBacklog.mockResolvedValue({
      suggestions: [],
      pagination: { page: 1, page_size: 50, total: 0, total_pages: 1 },
      status_counts: { pending: 0, approved: 0, rejected: 0 },
    })

    const result = await app.inject({ method: 'GET', url: `${BACKLOG_URL}?status=rejected` })

    expect(result.statusCode).toBe(200)
    expect(policyService.listSuggestionBacklog).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected' })
    )
  })

  it('rejects an unknown status instead of silently listing pending', async () => {
    const result = await app.inject({ method: 'GET', url: `${BACKLOG_URL}?status=everything` })

    expect(result.statusCode).toBe(400)
    expect(policyService.listSuggestionBacklog).not.toHaveBeenCalled()
  })

  it('caps the page size so no caller can pull the whole backlog in one request', async () => {
    const result = await app.inject({ method: 'GET', url: `${BACKLOG_URL}?page_size=5000` })

    expect(result.statusCode).toBe(400)
    expect(policyService.listSuggestionBacklog).not.toHaveBeenCalled()
  })

  it('refuses an unauthenticated backlog read', async () => {
    authState.userId = undefined
    authState.tenantId = undefined

    const result = await app.inject({ method: 'GET', url: BACKLOG_URL })

    expect(result.statusCode).toBe(401)
    expect(policyService.listSuggestionBacklog).not.toHaveBeenCalled()
  })

  it('surfaces a service failure as a 500 rather than an empty backlog', async () => {
    policyService.listSuggestionBacklog.mockRejectedValue(new Error('boom'))

    const result = await app.inject({ method: 'GET', url: BACKLOG_URL })

    expect(result.statusCode).toBe(500)
    expect(result.json().error).toBe('boom')
  })
})

describe('sender policy suggestion review route', () => {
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

  it('approves exactly the ids it was given', async () => {
    policyService.reviewSuggestions.mockResolvedValue({ reviewed: 1, approved: 1, rejected: 0 })

    const result = await app.inject({
      method: 'POST',
      url: REVIEW_URL,
      payload: {
        suggestion_ids: ['11111111-1111-4111-8111-111111111111'],
        decision: 'approve',
      },
    })

    expect(result.statusCode).toBe(200)
    expect(policyService.reviewSuggestions).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      suggestionIds: ['11111111-1111-4111-8111-111111111111'],
      decision: 'approve',
      userId: 'user-1',
    })
  })

  it('dismisses exactly the ids it was given', async () => {
    policyService.reviewSuggestions.mockResolvedValue({ reviewed: 2, approved: 0, rejected: 2 })

    const result = await app.inject({
      method: 'POST',
      url: REVIEW_URL,
      payload: {
        suggestion_ids: [
          '11111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222',
        ],
        decision: 'reject',
      },
    })

    expect(result.statusCode).toBe(200)
    expect(policyService.reviewSuggestions).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'reject' })
    )
    expect(result.json().result.rejected).toBe(2)
  })

  it('has no "approve all" escape hatch — an empty id list is refused', async () => {
    const result = await app.inject({
      method: 'POST',
      url: REVIEW_URL,
      payload: { suggestion_ids: [], decision: 'approve' },
    })

    expect(result.statusCode).toBe(400)
    expect(policyService.reviewSuggestions).not.toHaveBeenCalled()
  })

  it('refuses an unknown decision verb', async () => {
    const result = await app.inject({
      method: 'POST',
      url: REVIEW_URL,
      payload: {
        suggestion_ids: ['11111111-1111-4111-8111-111111111111'],
        decision: 'approve_all',
      },
    })

    expect(result.statusCode).toBe(400)
    expect(policyService.reviewSuggestions).not.toHaveBeenCalled()
  })

  it('refuses an unauthenticated review', async () => {
    authState.userId = undefined
    authState.tenantId = undefined

    const result = await app.inject({
      method: 'POST',
      url: REVIEW_URL,
      payload: {
        suggestion_ids: ['11111111-1111-4111-8111-111111111111'],
        decision: 'approve',
      },
    })

    expect(result.statusCode).toBe(401)
    expect(policyService.reviewSuggestions).not.toHaveBeenCalled()
  })
})
