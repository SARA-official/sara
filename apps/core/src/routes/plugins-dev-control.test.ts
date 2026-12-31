import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

const TENANT_A = '00000000-0000-4000-8000-00000000000a'
const TENANT_B = '00000000-0000-4000-8000-00000000000b'
const USER = '00000000-0000-4000-8000-000000000001'

const auth = vi.hoisted(() => ({
  session: { tenantId: '00000000-0000-4000-8000-00000000000a', userId: 'user-1' } as {
    tenantId: string
    userId: string
  } | null,
}))

vi.mock('../services/GuestAccessService', async (original) => ({
  ...await original<object>(), guestAccessService: { assertOwnDecision: async () => undefined },
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (auth.session === null) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.tenantId = auth.session.tenantId
    request.user = { id: auth.session.userId } as never
  },
  requirePlatformAdmin: async () => undefined,
}))

import { DevControlItemsService } from '../plugins/runner-host/dev-control-work-items'
import { InstallationInvocationRefusedError } from '../plugins/runner-host/installation-invocation'
import { devControlItemsRoutes, type DevControlItemsRoutesOptions } from './plugins-dev-control'

const DEMO_ENV = { NODE_ENV: 'development' } as NodeJS.ProcessEnv

const storedItem = (id: string, title: string) => ({
  id,
  refs: [{ source: 'manual', externalId: `ext-${id}` }],
  title: { value: title, source: 'manual', observedAtMs: 1 },
  status: { value: 'open', source: 'manual', observedAtMs: 1 },
  rawStatus: 'open',
})

const apps: Array<ReturnType<typeof Fastify>> = []

async function appWith(
  service: NonNullable<DevControlItemsRoutesOptions['service']>,
  env: NodeJS.ProcessEnv = DEMO_ENV
) {
  const app = Fastify()
  apps.push(app)
  await devControlItemsRoutes(app, { service, env })
  await app.ready()
  return app
}

const serviceStub = (
  overrides: Partial<NonNullable<DevControlItemsRoutesOptions['service']>> = {}
) => ({
  list: vi.fn(),
  create: vi.fn(),
  listDecisions: vi.fn(),
  recordDecision: vi.fn(),
  answerDecision: vi.fn(),
  resolveInstallation: vi.fn().mockResolvedValue(null),
  ...overrides,
})

afterEach(async () => {
  auth.session = { tenantId: TENANT_A, userId: USER }
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

describe('dev-control work-item routes', () => {
  it('401 without a session; nothing is resolved or invoked', async () => {
    auth.session = null
    const service = serviceStub()
    const app = await appWith(service)
    const get = await app.inject({ method: 'GET', url: '/api/plugins/dev-control/work-items' })
    const post = await app.inject({
      method: 'POST',
      url: '/api/plugins/dev-control/work-items',
      payload: { title: 'x' },
    })
    expect([get.statusCode, post.statusCode]).toEqual([401, 401])
    expect(service.list).not.toHaveBeenCalled()
    expect(service.create).not.toHaveBeenCalled()
  })

  it('reports not-installed as its own state, never as an empty list', async () => {
    const service = serviceStub({
      list: vi.fn().mockResolvedValue({ state: 'not_installed', installation: null }),
    })
    const app = await appWith(service)
    const response = await app.inject({ method: 'GET', url: '/api/plugins/dev-control/work-items' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ state: 'not_installed', installation: null })
    expect(response.json()).not.toHaveProperty('items')
  })

  it('lists the flattened items for the session tenant and user only', async () => {
    const service = serviceStub({
      list: vi.fn().mockResolvedValue({
        state: 'ok',
        installationId: 'inst-a',
        result: {
          items: [storedItem('i1', 'Ship work items')],
          coverage: { total: 1, mapped: 1, unknown: 0, unmappedRawStatuses: [] },
          truncated: false,
        },
      }),
    })
    const app = await appWith(service)
    // A client-supplied tenant is ignored: the operation is bound to the session tenant.
    const response = await app.inject({
      method: 'GET',
      url: `/api/plugins/dev-control/work-items?tenant_id=${TENANT_B}`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      state: 'ok',
      installationId: 'inst-a',
      items: [
        {
          id: 'i1',
          title: 'Ship work items',
          status: 'open',
          rawStatus: 'open',
          sources: ['manual'],
        },
      ],
      coverage: { total: 1, mapped: 1, unknown: 0, unmappedRawStatuses: [] },
      truncated: false,
    })
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, userId: USER })
    )
  })

  it('ignores a body naming another tenant and creates only for the session tenant', async () => {
    const service = serviceStub({
      create: vi.fn().mockResolvedValue({
        state: 'ok',
        installationId: 'inst-a',
        result: { item: storedItem('i2', 'New'), revision: 1, created: true },
      }),
    })
    const app = await appWith(service)
    const smuggled = await app.inject({
      method: 'POST',
      url: '/api/plugins/dev-control/work-items',
      payload: { title: 'New', tenant_id: TENANT_B },
    })
    // The extra field is stripped by the body schema; the item goes to the SESSION tenant.
    expect(smuggled.statusCode).toBe(201)
    expect(service.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ tenantId: TENANT_A }),
      { title: 'New', status: 'open' }
    )

    const created = await app.inject({
      method: 'POST',
      url: '/api/plugins/dev-control/work-items',
      payload: { title: '  New  ', status: 'in_progress' },
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({ state: 'ok', created: true, item: { id: 'i2' } })
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, userId: USER }),
      { title: 'New', status: 'in_progress' }
    )
  })

  it('maps refusals and plugin failures to bounded codes', async () => {
    const service = serviceStub({
      list: vi
        .fn()
        .mockRejectedValueOnce(
          new InstallationInvocationRefusedError('claim_refused', 'secret /host/path detail')
        )
        .mockResolvedValueOnce({
          state: 'run_failed',
          installationId: 'inst-a',
          code: 'PLUGIN_CAPABILITY_DENIED',
        }),
    })
    const app = await appWith(service)
    const refused = await app.inject({ method: 'GET', url: '/api/plugins/dev-control/work-items' })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toEqual({
      error: { code: 'claim_refused', message: 'The dev-control plugin could not be invoked.' },
    })
    expect(refused.body).not.toContain('/host/path')
    const failed = await app.inject({ method: 'GET', url: '/api/plugins/dev-control/work-items' })
    expect(failed.statusCode).toBe(502)
    expect(failed.json().error.code).toBe('PLUGIN_CAPABILITY_DENIED')
  })

  it('outside development/Demo: not-installed still answers, an installed plugin is 503', async () => {
    const production = { NODE_ENV: 'production' } as NodeJS.ProcessEnv
    const none = serviceStub()
    const app = await appWith(none, production)
    const response = await app.inject({ method: 'GET', url: '/api/plugins/dev-control/work-items' })
    expect(response.json()).toEqual({ state: 'not_installed', installation: null })
    expect(none.list).not.toHaveBeenCalled()

    const installed = serviceStub({
      resolveInstallation: vi.fn().mockResolvedValue({ installationId: 'inst-a', state: 'active' }),
    })
    const app2 = await appWith(installed, production)
    const blocked = await app2.inject({ method: 'GET', url: '/api/plugins/dev-control/work-items' })
    expect(blocked.statusCode).toBe(503)
    expect(installed.list).not.toHaveBeenCalled()
  })
})

const DECISIONS = '/api/plugins/dev-control/decisions'
const T0 = Date.parse('2026-09-29T10:00:00.000Z')
const storedDecision = (id: string, title: string) => ({
  id,
  title,
  question: 'Which path?',
  status: 'decided',
  decision: 'The plugin path.',
  decidedAtMs: T0,
  workItemId: null,
  createdAtMs: T0,
  updatedAtMs: T0,
})

describe('dev-control decision routes (D3)', () => {
  it('401 without a session; nothing is resolved or invoked', async () => {
    auth.session = null
    const service = serviceStub()
    const app = await appWith(service)
    const get = await app.inject({ method: 'GET', url: DECISIONS })
    const post = await app.inject({ method: 'POST', url: DECISIONS, payload: { title: 'x' } })
    expect([get.statusCode, post.statusCode]).toEqual([401, 401])
    expect(service.listDecisions).not.toHaveBeenCalled()
    expect(service.recordDecision).not.toHaveBeenCalled()
  })

  it('reports not-installed and update-required as states of their own', async () => {
    const service = serviceStub({
      listDecisions: vi
        .fn()
        .mockResolvedValueOnce({ state: 'not_installed', installation: null })
        .mockResolvedValueOnce({
          state: 'update_required',
          installationId: 'inst-a',
          requiredVersion: '0.4.0',
        }),
    })
    const app = await appWith(service)
    const none = await app.inject({ method: 'GET', url: DECISIONS })
    expect(none.statusCode).toBe(200)
    expect(none.json()).toEqual({ state: 'not_installed', installation: null })
    const old = await app.inject({ method: 'GET', url: DECISIONS })
    expect(old.statusCode).toBe(200)
    expect(old.json()).toEqual({
      state: 'update_required',
      installationId: 'inst-a',
      requiredVersion: '0.4.0',
    })
  })

  it('lists for the session tenant only and records with the session tenant', async () => {
    const service = serviceStub({
      listDecisions: vi.fn().mockResolvedValue({
        state: 'ok',
        installationId: 'inst-a',
        result: { decisions: [storedDecision('d1', 'Use plugins')], truncated: false },
      }),
      recordDecision: vi.fn().mockResolvedValue({
        state: 'ok',
        installationId: 'inst-a',
        result: { decision: storedDecision('d2', 'New'), revision: 1, created: true },
      }),
    })
    const app = await appWith(service)
    const listed = await app.inject({ method: 'GET', url: `${DECISIONS}?tenant_id=${TENANT_B}` })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toEqual({
      state: 'ok',
      installationId: 'inst-a',
      decisions: [
        {
          id: 'd1',
          title: 'Use plugins',
          question: 'Which path?',
          status: 'decided',
          decision: 'The plugin path.',
          decidedAt: '2026-09-29T10:00:00.000Z',
          createdAt: '2026-09-29T10:00:00.000Z',
          options: [],
          recipients: [],
          answer: null,
        },
      ],
      truncated: false,
    })
    expect(service.listDecisions).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, userId: USER })
    )

    const created = await app.inject({
      method: 'POST',
      url: DECISIONS,
      payload: { title: ' New ', status: 'decided', decision: ' Go ', tenant_id: TENANT_B },
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({ state: 'ok', created: true, decision: { id: 'd2' } })
    expect(service.recordDecision).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, userId: USER }),
      { title: 'New', question: '', status: 'decided', decision: 'Go' }
    )
  })

  it('refuses a decided decision without text and bounds plugin failures', async () => {
    const service = serviceStub({
      listDecisions: vi.fn().mockRejectedValue(new Error('pg: relation at /host/path')),
    })
    const app = await appWith(service)
    const invalid = await app.inject({
      method: 'POST',
      url: DECISIONS,
      payload: { title: 'x', status: 'decided' },
    })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().error.code).toBe('INVALID_DECISION')
    expect(service.recordDecision).not.toHaveBeenCalled()
    const failed = await app.inject({ method: 'GET', url: DECISIONS })
    expect(failed.statusCode).toBe(500)
    expect(failed.json().error.code).toBe('DEV_CONTROL_DECISIONS_FAILED')
    expect(failed.body).not.toContain('/host/path')
  })

  it('the service maps an active release without the handler to update_required', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(
        new InstallationInvocationRefusedError('unknown_handler', 'handler decisions.list')
      )
    const service = new DevControlItemsService({ db: {} as never, invocations: { invoke } })
    vi.spyOn(service, 'resolveInstallation').mockResolvedValue({
      installationId: 'inst-a',
      state: 'active',
    })
    await expect(service.listDecisions({ tenantId: TENANT_A, userId: USER })).resolves.toEqual({
      state: 'update_required',
      installationId: 'inst-a',
      requiredVersion: '0.4.0',
    })
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, handler: 'decisions.list' })
    )
    // Work items keep the refusal: only the decision surface knows which version it needs.
    await expect(service.list({ tenantId: TENANT_A, userId: USER })).rejects.toBeInstanceOf(
      InstallationInvocationRefusedError
    )
  })
})

describe('dev-control decision answers (PLG-L06)', () => {
  const ANSWER = `${DECISIONS}/d1/answer`
  const openDecision = {
    ...storedDecision('d1', 'UI host'),
    status: 'proposed',
    decision: '',
    decidedAtMs: null,
    options: [
      { id: 'o1', label: 'Web lane', consequence: 'Plugins wait.' },
      { id: 'o2', label: 'Plugins lane' },
    ],
    recipients: [{ kind: 'lane', id: 'owner', label: 'Owner' }],
    answer: null,
  }

  it('401 without a session; nothing is invoked', async () => {
    auth.session = null
    const service = serviceStub()
    const app = await appWith(service)
    const response = await app.inject({ method: 'POST', url: ANSWER, payload: { optionId: 'o1' } })
    expect(response.statusCode).toBe(401)
    expect(service.answerDecision).not.toHaveBeenCalled()
  })

  it('forwards for the session tenant only and passes the plugin shapes through', async () => {
    const answer = { requestId: 'd1', optionId: 'o2', answeredBy: USER, answeredAtMs: 1 }
    const service = serviceStub({
      answerDecision: vi.fn().mockResolvedValue({
        state: 'ok',
        installationId: 'inst-a',
        result: {
          outcome: 'accepted',
          revision: 2,
          decision: { ...openDecision, status: 'decided', decision: 'Plugins lane', answer },
        },
      }),
    })
    const app = await appWith(service)
    const response = await app.inject({
      method: 'POST',
      url: `${ANSWER}?tenant_id=${TENANT_B}`,
      payload: { optionId: 'o2' },
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toMatchObject({
      state: 'ok',
      installationId: 'inst-a',
      changed: true,
      decision: {
        id: 'd1',
        status: 'decided',
        decision: 'Plugins lane',
        options: openDecision.options,
        recipients: openDecision.recipients,
        answer,
      },
    })
    expect(service.answerDecision).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, userId: USER }),
      { id: 'd1', optionId: 'o2' }
    )
  })

  it('a body naming a tenant or answerer never reaches the plugin', async () => {
    const service = serviceStub({
      answerDecision: vi.fn().mockResolvedValue({ state: 'not_installed', installation: null }),
    })
    const app = await appWith(service)
    const response = await app.inject({
      method: 'POST',
      url: ANSWER,
      payload: { optionId: 'o1', tenant_id: TENANT_B, answeredBy: 'someone' },
    })
    expect(response.statusCode).toBe(200)
    expect(service.answerDecision).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A, userId: USER }),
      { id: 'd1', optionId: 'o1' }
    )
    const missing = await app.inject({ method: 'POST', url: ANSWER, payload: {} })
    expect(missing.statusCode).toBe(400)
  })

  it('reports not-installed, update-required and a refused answer as such', async () => {
    const service = serviceStub({
      answerDecision: vi
        .fn()
        .mockResolvedValueOnce({ state: 'not_installed', installation: null })
        .mockResolvedValueOnce({
          state: 'update_required',
          installationId: 'inst-a',
          requiredVersion: '0.5.0',
        })
        .mockResolvedValueOnce({
          state: 'ok',
          installationId: 'inst-a',
          result: { outcome: 'refused', reason: 'ALREADY_ANSWERED' },
        }),
    })
    const app = await appWith(service)
    const post = () => app.inject({ method: 'POST', url: ANSWER, payload: { optionId: 'o1' } })
    const none = await post()
    expect([none.statusCode, none.json()]).toEqual([
      200,
      { state: 'not_installed', installation: null },
    ])
    const old = await post()
    expect([old.statusCode, old.json()]).toEqual([
      200,
      { state: 'update_required', installationId: 'inst-a', requiredVersion: '0.5.0' },
    ])
    const refused = await post()
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error).toMatchObject({
      code: 'DECISION_ANSWER_REFUSED',
      reason: 'ALREADY_ANSWERED',
    })
  })

  it('the service requires 0.5.0 for answers and for asked decisions', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(new InstallationInvocationRefusedError('unknown_handler', 'handler'))
    const service = new DevControlItemsService({ db: {} as never, invocations: { invoke } })
    vi.spyOn(service, 'resolveInstallation').mockResolvedValue({
      installationId: 'inst-a',
      state: 'active',
    })
    const caller = { tenantId: TENANT_A, userId: USER }
    const updateRequired = {
      state: 'update_required',
      installationId: 'inst-a',
      requiredVersion: '0.5.0',
    }
    await expect(service.answerDecision(caller, { id: 'd1', optionId: 'o1' })).resolves.toEqual(
      updateRequired
    )
    expect(invoke).toHaveBeenLastCalledWith(
      expect.objectContaining({ handler: 'decisions.answer', input: { id: 'd1', optionId: 'o1' } })
    )
    await expect(
      service.recordDecision(caller, {
        title: 't',
        question: 'q',
        status: 'proposed',
        decision: '',
        options: [{ label: 'a' }, { label: 'b' }],
        recipients: [{ kind: 'lane', id: 'owner', label: 'Owner' }],
      })
    ).resolves.toEqual(updateRequired)
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ handler: 'decisions.ask' }))
  })
})
