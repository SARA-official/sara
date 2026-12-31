import type { ObjectWikiPage, WikiChangeReport, WikiRevision } from '@sara/contracts'
import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import { ObjectWikiRestoreError } from '../services/semantic-memory/wiki/ObjectWikiProjectionRestore'
import type { ObjectWikiItemActionInput } from '../services/semantic-memory/wiki/ObjectWikiItemActionService'
import {
  ObjectWikiRolloutDeniedError,
  ObjectWikiSubjectNotFoundError,
  type ObjectWikiReadInput,
} from '../services/semantic-memory/wiki/ObjectWikiProjectionService'

vi.mock('../middleware/auth', () => ({
  setProtectedResponseNoStore: () => {},
  requirePlatformAdmin: async (_request: FastifyRequest, reply: FastifyReply) => reply.status(403).send({ error: 'Forbidden' }),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const tenantId = request.headers['x-test-tenant-id']
    if (typeof tenantId !== 'string' || !tenantId.trim()) return
    request.tenantId = tenantId
    request.tenantRole = request.headers['x-test-role'] === 'admin' ? 'admin' : 'user'
    request.user = {
      id: '10000000-0000-4000-8000-000000000002',
      email: 'test@example.invalid',
      tenant_id: tenantId,
    }
  },
}))

vi.mock('../services/atomic-units/ObjectWikiProjectionRuntime', () => ({
  readObjectWikiProjection: () => {
    throw new Error('production runtime must not be composed in this test')
  },
  getObjectWikiProjectionService: () => {
    throw new Error('production runtime must not be composed in this test')
  },
  getObjectWikiItemActionService: () => {
    throw new Error('production runtime must not be composed in this test')
  },
}))

import { ObjectWikiItemActionError } from '../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import { objectWikiItemActionRoutes, objectWikiRoutes, requestLanguage } from './object-wiki'

const tenantId = '10000000-0000-4000-8000-000000000001'
const objectId = '40000000-0000-4000-8000-000000000001'

function page(state: ObjectWikiPage['generation']['state']): ObjectWikiPage {
  return {
    schema: 'sara.object-wiki-page.v1',
    subject: {
      object_type: 'contact',
      object_id: objectId,
      object_ref_id: '50000000-0000-4000-8000-000000000001',
      display_name: 'Nora Sonntag',
    },
    language: 'en',
    projection: null,
    summary: null,
    sections: [],
    coverage: { unit_count: 0, source_count: 0, contested_count: 0, omitted: [], complete: true },
    generation: {
      state,
      in_progress: false,
      reason: state === 'disabled' ? 'ROLLOUT_DENIED:decision_missing' : null,
      generated_at: '2026-08-29T10:00:00.000Z',
      fingerprint: 'ff'.repeat(32),
      prompt_version: null,
      renderer_version: 'object-wiki-renderer.v1',
      model: null,
      llm_items_accepted: 0,
      llm_items_dropped: {},
      deterministic_items: 0,
      regeneration: {
        status: 'none',
        units_newer_than_page: null,
        queued_at: null,
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
    },
    actions: { enabled: false, reason: 'NO_PROJECTION' },
    limitations: [],
  }
}

async function app(
  read: (input: ObjectWikiReadInput) => Promise<ObjectWikiPage>,
  enqueueRegeneration?: (
    input: ObjectWikiReadInput,
    origin?: 'item_action' | 'manual'
  ) => Promise<{
    status: 'none' | 'queued' | 'running' | 'failed'
    queued_at: string | null
    started_at: string | null
    last_error_at: string | null
    last_error_reason: string | null
  }>
) {
  const fastify = Fastify()
  const calls: ObjectWikiReadInput[] = []
  await fastify.register(objectWikiRoutes, {
    service: {
      // Annotated explicitly: fastify's register options are not contextually typed, so an
      // unannotated parameter here is an implicit any (TS7006) under the test project.
      async read(input: ObjectWikiReadInput) {
        calls.push(input)
        return read(input)
      },
      ...(enqueueRegeneration ? { enqueueRegeneration } : {}),
    },
  })
  return { fastify, calls }
}

describe('objectWikiRoutes', () => {
  it('queues an explicit refresh only after the canonical actor-scoped read succeeds', async () => {
    const enqueueRegeneration = vi.fn().mockResolvedValue({
      status: 'queued',
      queued_at: '2026-10-20T19:00:00.000Z',
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
    })
    const current = {
      ...page('current'),
      projection: {
        projection_id: '60000000-0000-4000-8000-000000000001',
        head_version: 4,
        unit_set_hash: 'aa'.repeat(32),
      },
    } satisfies ObjectWikiPage
    const { fastify, calls } = await app(async () => current, enqueueRegeneration)

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: { action: 'refresh', language: 'de' },
    })

    expect(response.statusCode).toBe(202)
    expect(response.json()).toEqual({
      status: 'accepted',
      previous_projection_id: current.projection?.projection_id,
      regeneration: {
        status: 'queued',
        queued_at: '2026-10-20T19:00:00.000Z',
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
    })
    expect(calls).toHaveLength(1)
    expect(enqueueRegeneration).toHaveBeenCalledWith(calls[0], 'manual')
  })

  it.each([
    {
      name: 'an unreadable subject',
      error: new ObjectWikiSubjectNotFoundError('SUBJECT_UNKNOWN'),
      status: 404,
    },
    {
      name: 'a denied rollout',
      error: new ObjectWikiRolloutDeniedError('decision_missing', 'disabled', 'not enabled'),
      status: 403,
    },
  ])('does not enqueue an explicit refresh for $name', async ({ error, status }) => {
    const enqueueRegeneration = vi.fn()
    const { fastify } = await app(async () => {
      throw error
    }, enqueueRegeneration)

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: { action: 'refresh', language: 'de' },
    })

    expect(response.statusCode).toBe(status)
    expect(enqueueRegeneration).not.toHaveBeenCalled()
  })

  it('serves the page with its machine state, including disabled-with-reason', async () => {
    for (const state of ['current', 'stale', 'deterministic', 'disabled', 'unavailable'] as const) {
      const { fastify, calls } = await app(async () => page(state))
      const response = await fastify.inject({
        method: 'GET',
        url: `/api/knowledge/wiki/contact/${objectId}?language=de`,
        headers: { 'x-test-tenant-id': tenantId },
      })
      expect(response.statusCode).toBe(200)
      const body = response.json()
      expect(body.status).toBe('ok')
      expect(body.page.generation.state).toBe(state)
      if (state === 'disabled') {
        expect(body.page.generation.reason).toBe('ROLLOUT_DENIED:decision_missing')
      }
      expect(calls[0]).toEqual({
        tenantId,
        userId: '10000000-0000-4000-8000-000000000002',
        objectType: 'contact',
        objectId,
        language: 'de',
      })
    }
  })

  it('takes the language from Accept-Language when the query does not name it', async () => {
    const { fastify, calls } = await app(async () => page('current'))
    await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/initiative/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId, 'accept-language': 'de-AT,de;q=0.9' },
    })
    expect(calls[0]).toMatchObject({ objectType: 'initiative', language: 'de' })
    expect(requestLanguage({ headers: { 'accept-language': 'fr-FR' } })).toBe('en')
    expect(requestLanguage({ headers: {} })).toBe('en')
  })

  it('maps subject not found to 404 and an AU4 read denial to 403 with the rollout reason', async () => {
    const notFound = await app(async () => {
      throw new ObjectWikiSubjectNotFoundError('SUBJECT_UNKNOWN')
    })
    const missing = await notFound.fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('WIKI_SUBJECT_NOT_FOUND')

    const denied = await app(async () => {
      throw new ObjectWikiRolloutDeniedError('decision_missing', 'disabled', 'no profile cell')
    })
    const forbidden = await denied.fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json()).toMatchObject({
      status: 'error',
      error: {
        code: 'WIKI_ROLLOUT_DENIED',
        rollout: { state: 'decision_missing', stage: 'disabled', reason: 'no profile cell' },
      },
    })
  })

  it('serves a company page as the plain page, without the contact presentation', async () => {
    // Plan item AU6.company-wiki: company is a page family of the wire contract. It reaches the
    // service under its own object type and gets no `contact_presentation` — that view model is
    // built for a person.
    const { fastify, calls } = await app(async () => page('deterministic'))
    const response = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/company/${objectId}?language=de`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(calls[0]).toMatchObject({ objectType: 'company', objectId, language: 'de' })
    expect(response.json().page.contact_presentation).toBeUndefined()
  })

  it('rejects an unknown object type or a non-uuid id, and requires a tenant', async () => {
    const { fastify, calls } = await app(async () => page('current'))
    const badType = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/task/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(badType.statusCode).toBe(400)
    const badId = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/wiki/contact/not-a-uuid',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(badId.statusCode).toBe(400)
    const noTenant = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/contact/${objectId}`,
    })
    expect(noTenant.statusCode).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it('maps an unexpected failure to 500 WIKI_READ_FAILED', async () => {
    const { fastify } = await app(async () => {
      throw new Error('boom')
    })
    const response = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(500)
    expect(response.json().error.code).toBe('WIKI_READ_FAILED')
  })
})

const actionRequest = {
  request_id: 'wiki-request-1',
  action: 'confirm',
  unit_id: '70000000-0000-4000-8000-000000000001',
  expected: {
    projection_id: '60000000-0000-4000-8000-000000000001',
    head_version: 3,
    unit_set_hash: 'cd'.repeat(32),
    unit_head: { head_key_hash: 'ab'.repeat(32), head_version: 4 },
  },
}

function changeReport(): WikiChangeReport {
  return {
    schema: 'sara.object-wiki-change-report.v1',
    revision_id: '90000000-0000-4000-8000-00000000000a',
    action: 'confirm',
    unit_id: actionRequest.unit_id,
    before: {
      support_state: 'supported',
      confirmation_state: 'unreviewed',
      exposure_state: 'active',
      head_version: 4,
    },
    after: {
      support_state: 'supported',
      confirmation_state: 'user_confirmed',
      exposure_state: 'active',
      head_version: 5,
      superseding_unit_id: null,
    },
    governed_action_id: '90000000-0000-4000-8000-00000000000b',
    operation_id: '90000000-0000-4000-8000-00000000000c',
    projection_regeneration: 'queued_in_background',
    exact_retry: false,
  }
}

async function actionApp(actions: {
  submit?: (input: ObjectWikiItemActionInput) => Promise<WikiChangeReport>
  listRevisions?: (input: unknown) => Promise<readonly WikiRevision[]>
  revert?: (input: unknown) => Promise<WikiChangeReport>
}) {
  const fastify = Fastify()
  const submitted: ObjectWikiItemActionInput[] = []
  await fastify.register(objectWikiItemActionRoutes, {
    actions: {
      async submit(input: ObjectWikiItemActionInput) {
        submitted.push(input)
        if (!actions.submit) throw new Error('submit not scripted')
        return actions.submit(input)
      },
      async listRevisions(input: unknown) {
        if (!actions.listRevisions) throw new Error('list not scripted')
        return actions.listRevisions(input)
      },
      async revert(input: unknown) {
        if (!actions.revert) throw new Error('revert not scripted')
        return actions.revert(input)
      },
    },
  })
  return { fastify, submitted }
}

describe('objectWikiItemActionRoutes', () => {
  it('accepts the design-section-E action path and returns the change report', async () => {
    const { fastify, submitted } = await actionApp({ submit: async () => changeReport() })

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}/items/wi_0123456789abcdef01234567/actions`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: actionRequest,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().status).toBe('ok')
    expect(response.json().report.after.confirmation_state).toBe('user_confirmed')
    expect(submitted[0]).toMatchObject({
      tenantId,
      userId: '10000000-0000-4000-8000-000000000002',
      objectType: 'contact',
      objectId,
      itemKey: 'wi_0123456789abcdef01234567',
      request: { action: 'confirm', request_id: 'wiki-request-1' },
    })
  })

  it('returns a stale head as 409 with the current head the page must reload to', async () => {
    const { fastify } = await actionApp({
      submit: async () => {
        throw new ObjectWikiItemActionError('WIKI_STALE_HEAD', 'moved', 409, {
          projection_id: '60000000-0000-4000-8000-000000000001',
          head_version: 4,
        })
      },
    })

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}/items/wi_0123456789abcdef01234567/actions`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: actionRequest,
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().error).toMatchObject({
      code: 'WIKI_STALE_HEAD',
      current: { projection_id: '60000000-0000-4000-8000-000000000001', head_version: 4 },
    })
  })

  it('rejects a malformed action body without reaching the service', async () => {
    const { fastify, submitted } = await actionApp({})

    for (const payload of [
      { ...actionRequest, action: 'delete' },
      { ...actionRequest, correction_text: 'not allowed on confirm' },
      { ...actionRequest, expected: { ...actionRequest.expected, unit_set_hash: 'short' } },
      { ...actionRequest, extra: true },
    ]) {
      const response = await fastify.inject({
        method: 'POST',
        url: `/api/knowledge/wiki/contact/${objectId}/items/wi_0123456789abcdef01234567/actions`,
        headers: { 'x-test-tenant-id': tenantId },
        payload,
      })
      expect(response.statusCode).toBe(400)
      expect(response.json().error.code).toBe('INVALID_REQUEST')
    }
    expect(submitted).toHaveLength(0)
  })

  it('requires an authenticated tenant scope for every route in the family', async () => {
    const { fastify, submitted } = await actionApp({})

    for (const url of [
      `/api/knowledge/wiki/contact/${objectId}/items/wi_1/actions`,
      `/api/knowledge/wiki/contact/${objectId}/revisions/90000000-0000-4000-8000-00000000000a/revert`,
    ]) {
      const response = await fastify.inject({ method: 'POST', url, payload: actionRequest })
      expect(response.statusCode).toBe(401)
      expect(response.json().error.code).toBe('AUTH_REQUIRED')
    }
    const history = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/contact/${objectId}/revisions`,
    })
    expect(history.statusCode).toBe(401)
    expect(submitted).toHaveLength(0)
  })

  it('serves the history and passes an item filter through verbatim', async () => {
    const listRevisions = vi.fn(async () => [])
    const { fastify } = await actionApp({ listRevisions })

    const response = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/wiki/contact/${objectId}/revisions?item_key=wi_0123456789abcdef01234567`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ revisions: [] })
    expect(listRevisions).toHaveBeenCalledWith(
      expect.objectContaining({ userId: '10000000-0000-4000-8000-000000000002', itemKey: 'wi_0123456789abcdef01234567', limit: 100 })
    )
  })

  it('reports the revert refusal with the code the client already renders', async () => {
    const revert = vi.fn(async () => {
      throw new ObjectWikiItemActionError(
        'WIKI_REVERT_UNAVAILABLE',
        'Reverting a withdraw needs an AU7 compensating action (REINSTATE_ACTION_NOT_AVAILABLE).',
        409
      )
    })
    const { fastify } = await actionApp({
      revert,
    })

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}/revisions/90000000-0000-4000-8000-00000000000a/revert`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: { request_id: 'wiki-revert-1' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('WIKI_REVERT_UNAVAILABLE')
    expect(response.json().error.message).toContain('REINSTATE_ACTION_NOT_AVAILABLE')
    expect(revert).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'wiki-revert-1' }))
  })

  it('rejects an invalid revert head before calling the service', async () => {
    const revert = vi.fn(async () => changeReport())
    const { fastify } = await actionApp({ revert })

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}/revisions/90000000-0000-4000-8000-00000000000a/revert`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: {
        request_id: 'wiki-revert-1',
        expected: { ...actionRequest.expected, unit_set_hash: 'short' },
      },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('INVALID_REQUEST')
    expect(revert).not.toHaveBeenCalled()
  })

  it('does not turn an unmapped failure into a conflict the user could retry into', async () => {
    const { fastify } = await actionApp({
      submit: async () => {
        throw new Error('boom')
      },
    })

    const response = await fastify.inject({
      method: 'POST',
      url: `/api/knowledge/wiki/contact/${objectId}/items/wi_0123456789abcdef01234567/actions`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: actionRequest,
    })

    expect(response.statusCode).toBe(500)
    expect(response.json().error.code).toBe('WIKI_ACTION_FAILED')
    expect(response.json().error.current).toBeUndefined()
  })
})


describe('contact profile version restoration', () => {
  const projectionId = '80000000-0000-4000-8000-000000000001'
  const url = `/api/knowledge/wiki/contact/${objectId}/versions/${projectionId}/restore`
  const payload = { language: 'de', request_id: 'restore-owner-request-1' }

  it('queues an admin restore without reading the page or starting a normal refresh', async () => {
    const fastify = Fastify()
    const read = vi.fn(async () => page('current'))
    const enqueueRestore = vi.fn(async () => ({ status: 'queued' as const, queued_at: '2026-10-28T20:00:00Z',
      started_at: null, last_error_at: null, last_error_reason: null }))
    await fastify.register(objectWikiRoutes, { service: { read, enqueueRestore } })
    try {
      const response = await fastify.inject({ method: 'POST', url,
        headers: { 'x-test-tenant-id': tenantId, 'x-test-role': 'admin' }, payload })
      expect(response.statusCode).toBe(202)
      expect(read).not.toHaveBeenCalled()
      expect(enqueueRestore).toHaveBeenCalledWith({ tenantId, userId: '10000000-0000-4000-8000-000000000002',
        objectType: 'contact', objectId, language: 'de' }, { projection_id: projectionId, request_id: payload.request_id })
    } finally { await fastify.close() }
  })

  it('refuses a normal workspace member before the restore service is called', async () => {
    const fastify = Fastify()
    const enqueueRestore = vi.fn()
    await fastify.register(objectWikiRoutes, { service: { read: vi.fn(), enqueueRestore } })
    try {
      const response = await fastify.inject({ method: 'POST', url, headers: { 'x-test-tenant-id': tenantId }, payload })
      expect(response.statusCode).toBe(403)
      expect(enqueueRestore).not.toHaveBeenCalled()
    } finally { await fastify.close() }
  })

  it('reports a changed Unit set as a visible conflict', async () => {
    const fastify = Fastify()
    const enqueueRestore = vi.fn(async () => { throw new ObjectWikiRestoreError('WIKI_RESTORE_UNIT_SET_CHANGED', 409) })
    await fastify.register(objectWikiRoutes, { service: { read: vi.fn(), enqueueRestore } })
    try {
      const response = await fastify.inject({ method: 'POST', url,
        headers: { 'x-test-tenant-id': tenantId, 'x-test-role': 'admin' }, payload })
      expect(response.statusCode).toBe(409)
      expect(response.json().error.message).toContain('geändert')
    } finally { await fastify.close() }
  })
})
