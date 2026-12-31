import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-auth-failure'] === 'legacy') {
      return reply.status(401).send({ error: 'Legacy authentication failure' })
    }
    const tenantId = request.headers['x-test-tenant-id']
    if (typeof tenantId !== 'string' || tenantId.length === 0) return
    request.tenantId = tenantId
    request.user = {
      id: String(request.headers['x-test-user-id'] ?? 'user-1'),
      email: 'start@example.invalid',
      tenant_id: tenantId,
      role: String(request.headers['x-test-role'] ?? 'admin'),
    }
  },
}))

vi.mock('../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => ({}),
}))

import { startRoutes } from '../start'
import {
  finalizeStartDecisionItems,
  isStartItemStale,
  isStartUpdateSinceLastVisit,
  normalizeStartTitle,
  startAttentionDecision,
  startContinueDecision,
  startService,
  startWorkforceDecision,
  type StartAttentionItem,
  type StartDecisionCandidate,
  type StartWorkforceUpdate,
} from '../../services/StartService'
import { OperationError } from '../../utils/errors'
import {
  START_CONTINUE_REASON_KEYS,
  type StartApiErrorEnvelope,
  type StartAttentionItemContract,
  type StartContinueItemContract,
  type StartWorkforceUpdateContract,
} from '@sara/contracts'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const AUTH_HEADERS = { 'x-test-tenant-id': TENANT_ID }

type AttentionCandidateItem = Omit<StartAttentionItem, 'rank' | 'is_stale'>

function asSharedAttentionContract(item: StartAttentionItem): StartAttentionItemContract {
  return item
}

function asSharedWorkforceContract(item: StartWorkforceUpdate): StartWorkforceUpdateContract {
  return item
}

function attentionCandidate(input: {
  entityKey: string
  relevance: number
  observedAt: string
  title?: string
  reasonKey?: `start.reason.${string}`
  urgencyBand?: StartAttentionItem['urgency_band']
}): StartDecisionCandidate<StartAttentionItem> {
  const item: AttentionCandidateItem = {
    id: input.entityKey,
    kind: 'task',
    title: input.title ?? input.entityKey,
    subtitle: null,
    href: `/tasks/${input.entityKey}`,
    reason: 'Legacy reason',
    priority: input.relevance,
    due_at: null,
    status: 'todo',
    metadata: {},
    reason_key: input.reasonKey ?? 'start.reason.taskOverdue',
    reason_params: {},
    urgency_band: input.urgencyBand ?? 'normal',
  }
  return { ...input, item }
}

async function createServer() {
  const server = Fastify({ logger: false })
  await server.register(startRoutes)
  return server
}

describe('Start backend decision contract', () => {
  it('produces deterministic rank order and stable identity-dedup survivors', () => {
    const now = new Date('2026-08-09T12:00:00.000Z')
    const candidates = [
      attentionCandidate({
        entityKey: 'task:b',
        relevance: 84,
        observedAt: '2026-08-08T12:00:00.000Z',
      }),
      attentionCandidate({
        entityKey: 'task:a',
        relevance: 94,
        observedAt: '2026-07-01T12:00:00.000Z',
        title: 'High relevance survivor',
        urgencyBand: 'high',
      }),
      attentionCandidate({
        entityKey: 'task:a',
        relevance: 84,
        observedAt: '2026-08-09T11:00:00.000Z',
        title: 'Newer but lower relevance duplicate',
      }),
      attentionCandidate({
        entityKey: 'task:c',
        relevance: 84,
        observedAt: '2026-08-08T12:00:00.000Z',
      }),
      attentionCandidate({
        entityKey: 'task:d',
        relevance: 60,
        observedAt: 'invalid',
        title: 'Zulu duplicate',
      }),
      attentionCandidate({
        entityKey: 'task:d',
        relevance: 60,
        observedAt: 'invalid',
        title: 'Alpha duplicate',
      }),
    ]

    const first = finalizeStartDecisionItems(candidates, now)
    const second = finalizeStartDecisionItems([...candidates].reverse(), now)

    expect(first).toEqual(second)
    expect(first.map(({ id, rank }) => [id, rank])).toEqual([
      ['task:a', 1],
      ['task:b', 2],
      ['task:c', 3],
      ['task:d', 4],
    ])
    expect(first[0]).toMatchObject({
      title: 'High relevance survivor',
      urgency_band: 'high',
      is_stale: true,
    })
    expect(first[3]?.title).toBe('Alpha duplicate')
    expect(asSharedAttentionContract(first[0]!)).toMatchObject({ rank: 1 })
  })

  it('applies the inclusive 21-day stale boundary in the backend', () => {
    const now = new Date('2026-08-09T12:00:00.000Z')
    expect(isStartItemStale('2026-07-19T12:00:00.000Z', now)).toBe(false)
    expect(isStartItemStale('2026-07-19T11:59:59.999Z', now)).toBe(true)
    expect(isStartItemStale(null, now)).toBe(true)
  })

  it('owns urgency bands and reason keys for every attention and workforce state', () => {
    expect(startAttentionDecision('approval', 'pending')).toMatchObject({
      urgencyBand: 'high',
      reasonKey: 'start.reason.approvalPending',
    })
    expect(startAttentionDecision('run', 'needs_input')).toMatchObject({
      urgencyBand: 'high',
      reasonKey: 'start.reason.runNeedsInput',
    })
    expect(startAttentionDecision('run', 'paused')).toMatchObject({
      urgencyBand: 'normal',
      reasonKey: 'start.reason.runPaused',
    })
    expect(startAttentionDecision('task', 'todo', 'urgent')).toMatchObject({
      urgencyBand: 'high',
      reasonKey: 'start.reason.taskOverdue',
    })
    expect(startAttentionDecision('task', 'todo', 'normal')).toMatchObject({
      urgencyBand: 'normal',
      reasonKey: 'start.reason.taskOverdue',
    })
    expect(startAttentionDecision('run', 'running')).toBeNull()

    expect(startWorkforceDecision('needs_input')?.urgencyBand).toBe('high')
    expect(startWorkforceDecision('failed')?.urgencyBand).toBe('high')
    expect(startWorkforceDecision('paused')?.urgencyBand).toBe('normal')
    expect(startWorkforceDecision('running')?.urgencyBand).toBe('normal')
    expect(startWorkforceDecision('completed')?.urgencyBand).toBe('low')

    const workforceContract = asSharedWorkforceContract({
      id: 'run:contract',
      status: 'running',
      title: 'Contract run',
      summary: 'Step 1/2',
      href: '/operations/runs/contract',
      updated_at: '2026-08-09T12:00:00.000Z',
      metadata: {},
      is_since_last_visit: true,
      run_started_at: '2026-08-09T11:00:00.000Z',
      rank: 1,
      reason_key: 'start.reason.workforceRunning',
      reason_params: { current_step: 1, max_steps: 2 },
      urgency_band: 'normal',
      is_stale: false,
    })
    expect(workforceContract.reason_key).toBe('start.reason.workforceRunning')
    expect(workforceContract.is_since_last_visit).toBe(true)
    expect(workforceContract.run_started_at).toBe('2026-08-09T11:00:00.000Z')
  })

  it('owns the away split so the client never redoes the date math', () => {
    const lastVisit = '2026-08-05T09:00:00.000Z'

    // Inclusive at the boundary, in both directions.
    expect(isStartUpdateSinceLastVisit('2026-08-05T10:00:00.000Z', lastVisit)).toBe(true)
    expect(isStartUpdateSinceLastVisit('2026-08-05T09:00:00.000Z', lastVisit)).toBe(true)
    expect(isStartUpdateSinceLastVisit('2026-08-05T08:59:59.999Z', lastVisit)).toBe(false)
    expect(isStartUpdateSinceLastVisit(new Date('2026-08-06T00:00:00.000Z'), lastVisit)).toBe(true)

    // No recorded visit: there is nothing to be "since", so nothing is withheld.
    expect(isStartUpdateSinceLastVisit('2026-07-01T00:00:00.000Z', null)).toBe(true)
    expect(isStartUpdateSinceLastVisit(null, null)).toBe(true)
    expect(isStartUpdateSinceLastVisit('2026-07-01T00:00:00.000Z', 'not a date')).toBe(true)

    // Once a boundary exists, an unusable observation cannot be proven to be after it.
    expect(isStartUpdateSinceLastVisit(null, lastVisit)).toBe(false)
    expect(isStartUpdateSinceLastVisit('not a date', lastVisit)).toBe(false)
  })

  it('explains every continue candidate with a closed key and data-only params', () => {
    const table = [
      ['run', 'needs_input', 'start.reason.continueRunNeedsInput'],
      ['run', 'paused', 'start.reason.continueRunPaused'],
      ['run', 'running', 'start.reason.continueRunActive'],
      ['task', 'in_progress', 'start.reason.continueTaskInProgress'],
      ['task', 'todo', 'start.reason.continueTaskOpen'],
      ['approval', 'task.create', 'start.reason.continueApprovalPending'],
      ['resume', 'task', 'start.reason.resumeRecent'],
    ] as const

    for (const [kind, status, expectedKey] of table) {
      const decision = startContinueDecision(kind, status)
      expect(decision.reasonKey).toBe(expectedKey)
      expect(START_CONTINUE_REASON_KEYS).toContain(decision.reasonKey)
      for (const value of Object.values(decision.reasonParams)) {
        expect(['string', 'number', 'boolean', 'object']).toContain(typeof value)
        if (typeof value === 'object') expect(value).toBeNull()
      }
    }

    // Overdue is a computed condition, not a stored status, so it is passed explicitly.
    expect(
      startContinueDecision('task', 'todo', { isOverdue: true, dueAt: '2026-08-08T00:00:00.000Z' })
    ).toEqual({
      reasonKey: 'start.reason.continueTaskOverdue',
      reasonParams: { status: 'todo', due_at: '2026-08-08T00:00:00.000Z' },
    })

    expect(
      startContinueDecision('run', 'running', { currentStep: 3, maxSteps: 25 }).reasonParams
    ).toEqual({ status: 'running', current_step: 3, max_steps: 25 })

    // Unusable step counters degrade to null rather than to a rendered string. This is the same
    // toFiniteNumber coercion the workforce block already applies, kept identical on purpose.
    expect(
      startContinueDecision('run', 'paused', { currentStep: 'x', maxSteps: undefined }).reasonParams
    ).toEqual({ status: 'paused', current_step: null, max_steps: null })
  })

  it('keeps the legacy continue prose alongside the new decision fields', () => {
    const item: StartContinueItemContract = {
      id: 'resume:/tasks',
      kind: 'resume',
      title: '/tasks',
      subtitle: null,
      href: '/tasks',
      reason: 'You last left this context here.',
      updated_at: '2026-08-09T12:00:00.000Z',
      metadata: {},
      ...(() => {
        const decision = startContinueDecision('resume', 'task')
        return { reason_key: decision.reasonKey, reason_params: decision.reasonParams }
      })(),
    }

    expect(item.reason).toBe('You last left this context here.')
    expect(item.reason_key).toBe('start.reason.resumeRecent')
    expect(item.reason_params).toEqual({ entity_type: 'task' })
  })

  it('normalizes source titles without using display text as identity', () => {
    expect(normalizeStartTitle('  Quarterly\n\t review\u0000 ', 'Fallback')).toBe(
      'Quarterly review'
    )
    expect(normalizeStartTitle(null, 'Fallback')).toBe('Fallback')
  })

  it('omits decision items with no machine-readable explanation', () => {
    const unexplained = attentionCandidate({
      entityKey: 'task:unexplained',
      relevance: 100,
      observedAt: '2026-08-09T11:00:00.000Z',
    })
    unexplained.item.reason_key = '' as `start.reason.${string}`

    expect(finalizeStartDecisionItems([unexplained], new Date('2026-08-09T12:00:00Z'))).toEqual([])
  })
})

describe('Start route error and compatibility contract', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['GET', '/api/start', undefined],
    ['GET', '/api/start/layouts', undefined],
    ['POST', '/api/start/layouts', { scope: 'personal', name: 'Personal' }],
    ['PATCH', '/api/start/layouts/layout-1', { name: 'Updated' }],
    ['DELETE', '/api/start/layouts/layout-1', undefined],
    ['POST', '/api/start/layouts/layout-1/activate', undefined],
    ['POST', '/api/start/layouts/layout-1/set-tenant-default', undefined],
    ['POST', '/api/start/resume', { route: '/tasks' }],
  ] as const)(
    '%s %s returns the canonical authorization envelope',
    async (method, url, payload) => {
      const server = await createServer()
      const response = await server.inject({ method, url, ...(payload ? { payload } : {}) })

      expect(response.statusCode).toBe(401)
      const expectedEnvelope: StartApiErrorEnvelope = {
        error: {
          code: 'START_AUTH_REQUIRED',
          message: 'Authentication is required',
          retryable: false,
        },
      }
      expect(response.json()).toMatchObject(expectedEnvelope)
      expect(response.json()).toMatchObject({ trace_id: expect.any(String) })
      await server.close()
    }
  )

  it('returns canonical field-aware validation errors', async () => {
    const server = await createServer()
    const response = await server.inject({
      method: 'POST',
      url: '/api/start/layouts',
      headers: AUTH_HEADERS,
      payload: { scope: 'personal', name: '' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({
      error: {
        code: 'START_INVALID_REQUEST',
        field: 'name',
        params: { issue_count: 1 },
        retryable: false,
      },
    })
    await server.close()
  })

  it('canonicalizes authentication failures emitted before the route handler', async () => {
    const server = await createServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/start',
      headers: { 'x-test-auth-failure': 'legacy' },
    })

    expect(response.statusCode).toBe(401)
    expect(response.json()).toMatchObject({
      error: {
        code: 'START_AUTH_REQUIRED',
        message: 'Legacy authentication failure',
        retryable: false,
      },
      trace_id: expect.any(String),
    })
    await server.close()
  })

  it.each([
    ['getOverview', 'GET', '/api/start', undefined, 'START_OVERVIEW_LOAD_FAILED', true],
    ['getLayouts', 'GET', '/api/start/layouts', undefined, 'START_LAYOUTS_LOAD_FAILED', true],
    [
      'createLayout',
      'POST',
      '/api/start/layouts',
      { scope: 'personal', name: 'Personal' },
      'START_LAYOUT_CREATE_FAILED',
      false,
    ],
    [
      'updateLayout',
      'PATCH',
      '/api/start/layouts/layout-1',
      { name: 'Updated' },
      'START_LAYOUT_UPDATE_FAILED',
      false,
    ],
    [
      'deleteLayout',
      'DELETE',
      '/api/start/layouts/layout-1',
      undefined,
      'START_LAYOUT_DELETE_FAILED',
      false,
    ],
    [
      'activateLayout',
      'POST',
      '/api/start/layouts/layout-1/activate',
      undefined,
      'START_LAYOUT_ACTIVATE_FAILED',
      false,
    ],
    [
      'setTenantDefault',
      'POST',
      '/api/start/layouts/layout-1/set-tenant-default',
      undefined,
      'START_TENANT_DEFAULT_UPDATE_FAILED',
      false,
    ],
    [
      'recordResume',
      'POST',
      '/api/start/resume',
      { route: '/tasks' },
      'START_RESUME_UPDATE_FAILED',
      false,
    ],
  ] as const)(
    '%s failure returns its endpoint-specific canonical envelope',
    async (methodName, method, url, payload, code, retryable) => {
      vi.spyOn(startService, methodName).mockRejectedValueOnce(new Error('source unavailable'))
      const server = await createServer()
      const response = await server.inject({
        method,
        url,
        headers: AUTH_HEADERS,
        ...(payload ? { payload } : {}),
      })

      expect(response.statusCode).toBe(500)
      expect(response.json()).toMatchObject({
        error: { code, retryable },
        trace_id: expect.any(String),
      })
      await server.close()
    }
  )

  it('maps domain operation errors without weakening tenant-admin authorization', async () => {
    const setDefault = vi
      .spyOn(startService, 'setTenantDefault')
      .mockRejectedValueOnce(
        new OperationError('Forbidden - tenant admin required', 'FORBIDDEN', 403)
      )
    const server = await createServer()
    const response = await server.inject({
      method: 'POST',
      url: '/api/start/layouts/layout-1/set-tenant-default',
      headers: { ...AUTH_HEADERS, 'x-test-role': 'user' },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({
      error: { code: 'START_FORBIDDEN', retryable: false },
    })
    expect(setDefault).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, isTenantAdmin: false })
    )
    await server.close()
  })

  it('preserves existing item fields while adding the backend decision fields', async () => {
    vi.spyOn(startService, 'getOverview').mockResolvedValueOnce({
      blocks: {
        attention_queue: {
          items: [
            {
              id: 'task:1',
              kind: 'task',
              title: 'Legacy title',
              subtitle: null,
              href: '/tasks/1',
              reason: 'Legacy reason',
              priority: 94,
              due_at: '2026-08-08T00:00:00.000Z',
              status: 'todo',
              metadata: { task_id: '1' },
              rank: 1,
              reason_key: 'start.reason.taskOverdue',
              reason_params: { due_at: '2026-08-08T00:00:00.000Z' },
              urgency_band: 'high',
              is_stale: false,
            },
          ],
        },
      },
    } as never)
    const server = await createServer()
    const response = await server.inject({
      method: 'GET',
      url: '/api/start',
      headers: AUTH_HEADERS,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().blocks.attention_queue.items[0]).toMatchObject({
      title: 'Legacy title',
      reason: 'Legacy reason',
      priority: 94,
      rank: 1,
      reason_key: 'start.reason.taskOverdue',
      urgency_band: 'high',
      is_stale: false,
    })
    await server.close()
  })
})

describe('Today hint preferences', () => {
  afterEach(() => vi.restoreAllMocks())
  it('uses the authenticated actor and changes only the selected hint kind', async () => {
    const update = vi.spyOn(startService, 'setHintType').mockResolvedValue({ kind: 'overlap', enabled: false })
    const server = await createServer()
    try {
      const response = await server.inject({ method:'PATCH',url:'/api/start/hints',headers:{...AUTH_HEADERS,'x-test-user-id':'reader-2'},payload:{kind:'overlap',enabled:false,user_id:'untrusted-body-actor'} })
      expect(response.statusCode).toBe(200)
      expect(update).toHaveBeenCalledWith({tenantId:TENANT_ID,userId:'reader-2'},'overlap',false)
    } finally { await server.close() }
  })
  it('rejects missing authentication and unknown hint kinds before invoking the writer', async () => {
    const update = vi.spyOn(startService, 'setHintType')
    const server = await createServer()
    try {
      expect((await server.inject({method:'PATCH',url:'/api/start/hints',payload:{kind:'overlap',enabled:false}})).statusCode).toBe(401)
      expect((await server.inject({method:'PATCH',url:'/api/start/hints',headers:AUTH_HEADERS,payload:{kind:'unknown',enabled:false}})).statusCode).toBe(400)
      expect(update).not.toHaveBeenCalled()
    } finally { await server.close() }
  })
})
