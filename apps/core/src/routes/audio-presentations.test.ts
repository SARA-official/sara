import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioPresentationError } from '../services/audio-presentation/AudioPresentationService'
import { audioPresentationRoutes, type AudioPresentationRouteService } from './audio-presentations'

const tenantA = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000003'
const assetId = '10000000-0000-4000-8000-0000000000a1'
const jobId = '10000000-0000-4000-8000-0000000000b1'
const threadId = '10000000-0000-4000-8000-0000000000c1'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1')
      return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = tenantA
    request.user = { id: userId, tenant_id: tenantA } as FastifyRequest['user']
  },
}))

const job = { job_id: jobId, asset_id: assetId, status: 'queued' }

describe('audioPresentationRoutes', () => {
  let app = Fastify()
  const service = {
    start: vi.fn(async () => ({ job_id: jobId, status: 'queued', already_running: false, job })),
    get: vi.fn(async () => job),
    cancel: vi.fn(async () => ({ ...job, status: 'cancelled' })),
    listForAsset: vi.fn(async () => ({ jobs: [job], limit: 20 })),
    listForConversation: vi.fn(async () => ({ jobs: [job] })),
  }

  const templateChoices = vi.fn(async () => ({
    default_template: 'business',
    templates: [{ key: 'business', name: 'Business', version: 1 }],
  }))

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    await app.register(audioPresentationRoutes, {
      service: service as unknown as AudioPresentationRouteService,
      templateChoices,
    })
  })
  afterEach(async () => {
    await app.close()
  })

  const member = { 'x-test-user': '1' }
  const base = '/api/audio-presentations'

  it('refuses every route without a session', async () => {
    const calls = [
      app.inject({ method: 'POST', url: base, payload: {} }),
      app.inject({ method: 'GET', url: `${base}?asset_id=${assetId}` }),
      app.inject({ method: 'GET', url: `${base}/${jobId}` }),
      app.inject({ method: 'POST', url: `${base}/${jobId}/cancel` }),
    ]
    for (const response of await Promise.all(calls)) expect(response.statusCode).toBe(401)
    expect(service.start).not.toHaveBeenCalled()
  })

  it('gives every member the template choice of their own workspace, and no one without a session', async () => {
    const refused = await app.inject({ method: 'GET', url: `${base}/templates` })
    expect(refused.statusCode).toBe(401)
    expect(templateChoices).not.toHaveBeenCalled()

    const response = await app.inject({ method: 'GET', url: `${base}/templates`, headers: member })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      default_template: 'business',
      templates: [{ key: 'business', name: 'Business', version: 1 }],
    })
    // The path is not read as a job id.
    expect(templateChoices).toHaveBeenCalledWith(tenantA)
    expect(service.get).not.toHaveBeenCalled()
  })

  it('forwards explicit lane test provenance with session-authoritative actor and tenant', async () => {
    const response = await app.inject({ method: 'POST', url: base, headers: member,
      payload: { asset_id: assetId, origin: { kind: 'lane_test' } } })
    expect(response.statusCode).toBe(202)
    expect(service.start).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: tenantA, userId, origin: expect.objectContaining({ kind: 'lane_test' }),
    }))
    const denied = await app.inject({ method: 'POST', url: base,
      payload: { asset_id: assetId, origin: { kind: 'lane_test' } } })
    expect(denied.statusCode).toBe(401)
    expect(service.start).toHaveBeenCalledTimes(1)
  })

  it('starts a job for the caller and answers 202 with the job', async () => {
    const response = await app.inject({
      method: 'POST',
      url: base,
      headers: member,
      payload: {
        asset_id: assetId,
        template: 'minutes',
        title: 'Jour fixe',
        focus: 'Budget',
        origin: { kind: 'chat', conversation_id: threadId },
      },
    })
    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({
      job_id: jobId,
      status: 'queued',
      already_running: false,
    })
    // Tenant and user come from the session; the body cannot name them.
    expect(service.start).toHaveBeenCalledWith({
      tenantId: tenantA,
      userId,
      assetId,
      template: 'minutes',
      title: 'Jour fixe',
      language: null,
      focus: 'Budget',
      origin: { kind: 'chat', conversationId: threadId, taskId: null, captureId: null },
    })
  })

  it('returns transcript choice as a successful non-job response and forwards an explicit choice', async () => {
    const needsChoice = {
      status: 'needs_choice',
      asset_id: assetId,
      transcript: {
        available_since: '2026-10-01T10:00:00.000Z',
        model: 'voice-model-v2',
        asset_id: assetId,
        name: 'Jour fixe.mp3',
      },
      options: [
        { id: 'reuse', label: 'Transkript verwenden' },
        { id: 'fresh', label: 'Neu transkribieren' },
      ],
      question: 'Soll ich es verwenden oder neu transkribieren?',
    }
    service.start.mockImplementationOnce(async () => needsChoice as never)
    const choice = await app.inject({
      method: 'POST',
      url: base,
      headers: member,
      payload: { asset_id: assetId, origin: { kind: 'api' } },
    })
    expect(choice.statusCode).toBe(200)
    expect(choice.json()).toEqual(needsChoice)

    await app.inject({
      method: 'POST',
      url: base,
      headers: member,
      payload: { asset_id: assetId, transcript: 'fresh', origin: { kind: 'api' } },
    })
    expect(service.start).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      assetId,
      template: null,
      title: null,
      language: null,
      focus: null,
      transcript: 'fresh',
      origin: { kind: 'api', conversationId: null, taskId: null, captureId: null },
    })
  })

  it('refuses a body with unknown fields, a missing origin or a foreign identity', async () => {
    for (const payload of [
      { asset_id: assetId },
      { asset_id: 'not-a-uuid', origin: { kind: 'api' } },
      { asset_id: assetId, origin: { kind: 'email' } },
      { asset_id: assetId, origin: { kind: 'api' }, user_id: userId },
      { asset_id: assetId, origin: { kind: 'api', tenant_id: tenantA } },
    ]) {
      const response = await app.inject({ method: 'POST', url: base, headers: member, payload })
      expect(response.statusCode).toBe(400)
      expect(response.json().code).toBe('VALIDATION_ERROR')
    }
    expect(service.start).not.toHaveBeenCalled()
  })

  it('answers the service refusal with its status, code and sentence', async () => {
    service.start.mockRejectedValueOnce(
      new AudioPresentationError('NOT_AUDIO', 'This file is not an audio recording.', {
        mime: 'application/pdf',
      })
    )
    const notAudio = await app.inject({
      method: 'POST',
      url: base,
      headers: member,
      payload: { asset_id: assetId, origin: { kind: 'api' } },
    })
    expect(notAudio.statusCode).toBe(415)
    expect(notAudio.json()).toEqual({
      error: 'This file is not an audio recording.',
      code: 'NOT_AUDIO',
      details: { mime: 'application/pdf' },
    })

    service.get.mockRejectedValueOnce(
      new AudioPresentationError('JOB_NOT_FOUND', 'This presentation job was not found.')
    )
    const missing = await app.inject({ method: 'GET', url: `${base}/${jobId}`, headers: member })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().code).toBe('JOB_NOT_FOUND')
  })

  it('reads one job, lists the jobs of a recording and cancels, always as the caller', async () => {
    const one = await app.inject({ method: 'GET', url: `${base}/${jobId}`, headers: member })
    expect(one.statusCode).toBe(200)
    expect(service.get).toHaveBeenCalledWith({ tenantId: tenantA, userId, jobId })

    const list = await app.inject({
      method: 'GET',
      url: `${base}?asset_id=${assetId}`,
      headers: member,
    })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual({ jobs: [job], limit: 20 })
    expect(service.listForAsset).toHaveBeenCalledWith({ tenantId: tenantA, userId, assetId })

    const conversation = await app.inject({
      method: 'GET',
      url: `${base}?conversation_id=${threadId}`,
      headers: member,
    })
    expect(conversation.statusCode).toBe(200)
    expect(conversation.json()).toEqual({ jobs: [job] })
    expect(service.listForConversation).toHaveBeenCalledWith({
      tenantId: tenantA,
      userId,
      conversationId: threadId,
    })

    const cancelled = await app.inject({
      method: 'POST',
      url: `${base}/${jobId}/cancel`,
      headers: member,
    })
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().status).toBe('cancelled')
    expect(service.cancel).toHaveBeenCalledWith({ tenantId: tenantA, userId, jobId })
  })

  it('refuses a list without a recording and an id that is not one', async () => {
    expect((await app.inject({ method: 'GET', url: base, headers: member })).statusCode).toBe(400)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `${base}?asset_id=${assetId}&conversation_id=${threadId}`,
          headers: member,
        })
      ).statusCode
    ).toBe(400)
    expect(
      (await app.inject({ method: 'GET', url: `${base}/latest`, headers: member })).statusCode
    ).toBe(400)
    expect(service.get).not.toHaveBeenCalled()
  })
})
