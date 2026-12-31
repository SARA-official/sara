import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000003'
const captureId = '10000000-0000-4000-8000-0000000000c1'
const assetId = '10000000-0000-4000-8000-0000000000a1'

const service = vi.hoisted(() => ({
  makePresentation: vi.fn(),
  dispose: vi.fn(),
  handOver: vi.fn(),
  shareAttachments: vi.fn(),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1')
      return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = tenantId
    request.user = { id: userId, tenant_id: tenantId } as FastifyRequest['user']
  },
}))
vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({ actorType: 'user', actorId: userId, tenantId }),
}))
vi.mock('../services/WorkCaptureService', () => ({
  CaptureInTrashConflictError: class extends Error {},
  CaptureRetainedConflictError: class extends Error {},
  CaptureTrashExpiredConflictError: class extends Error {},
  workCaptureService: service,
}))

import { AudioPresentationError } from '../services/audio-presentation/AudioPresentationService'
import { workCaptureRoutes } from './work-captures'

describe('POST /api/work/captures/:id/disposition { action: make_presentation }', () => {
  let app = Fastify()
  const url = `/api/work/captures/${captureId}/disposition`
  const member = { 'x-test-user': '1' }

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    await app.register(workCaptureRoutes)
  })
  afterEach(async () => {
    await app.close()
  })

  it('starts the job for the capture owner and answers 202 with the capture and the job', async () => {
    service.makePresentation.mockResolvedValue({
      capture: { id: captureId },
      presentation: { job_id: 'job', status: 'queued', already_running: false, job: {} },
    })
    const response = await app.inject({
      method: 'POST',
      url,
      headers: member,
      payload: {
        action: 'make_presentation',
        asset_id: assetId,
        template: 'minutes',
        transcript: 'fresh',
      },
    })
    expect(response.statusCode).toBe(202)
    expect(response.json().presentation.status).toBe('queued')
    expect(service.makePresentation).toHaveBeenCalledWith(
      { tenantId, ownerUserId: userId },
      captureId,
      {
        action: 'make_presentation',
        asset_id: assetId,
        template: 'minutes',
        transcript: 'fresh',
      },
      expect.objectContaining({ actorId: userId })
    )
    expect(service.dispose).not.toHaveBeenCalled()
  })

  it('returns needs_choice inside presentation without a job id', async () => {
    service.makePresentation.mockResolvedValue({
      capture: { id: captureId },
      presentation: {
        status: 'needs_choice',
        asset_id: assetId,
        transcript: {
          available_since: '2026-10-10T10:00:00.000Z',
          model: 'model-name',
          asset_id: assetId,
          name: 'aufnahme.mp3',
        },
        options: [
          { id: 'reuse', label: 'Transkript verwenden' },
          { id: 'fresh', label: 'Neu transkribieren' },
        ],
        question: 'Soll ich es verwenden oder neu transkribieren?',
      },
    })
    const response = await app.inject({
      method: 'POST',
      url,
      headers: member,
      payload: { action: 'make_presentation', asset_id: assetId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      capture: { id: captureId },
      presentation: {
        status: 'needs_choice',
        asset_id: assetId,
        options: [{ id: 'reuse' }, { id: 'fresh' }],
      },
    })
    expect(response.json().presentation).not.toHaveProperty('job_id')
  })

  it('needs a session and a recording id, and accepts no other field', async () => {
    const anonymous = await app.inject({
      method: 'POST',
      url,
      payload: { action: 'make_presentation', asset_id: assetId },
    })
    expect(anonymous.statusCode).toBe(401)
    for (const payload of [
      { action: 'make_presentation' },
      { action: 'make_presentation', asset_id: 'nope' },
      { action: 'make_presentation', asset_id: assetId, origin: { kind: 'chat' } },
    ]) {
      const response = await app.inject({ method: 'POST', url, headers: member, payload })
      expect(response.statusCode).toBe(400)
    }
    expect(service.makePresentation).not.toHaveBeenCalled()
  })

  it("answers the job service's refusal with its status and code", async () => {
    service.makePresentation.mockRejectedValue(
      new AudioPresentationError('ASSET_PROCESSING_NOT_AUTHORIZED', 'Not released for SARA.')
    )
    const response = await app.inject({
      method: 'POST',
      url,
      headers: member,
      payload: { action: 'make_presentation', asset_id: assetId },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('ASSET_PROCESSING_NOT_AUTHORIZED')
  })

  it('leaves the dispositions where they were', async () => {
    service.dispose.mockResolvedValue({ capture: { id: captureId } })
    const response = await app.inject({
      method: 'POST',
      url,
      headers: member,
      payload: { action: 'keep_note' },
    })
    expect(response.statusCode).toBe(200)
    expect(service.dispose).toHaveBeenCalled()
    expect(service.makePresentation).not.toHaveBeenCalled()
  })
})
