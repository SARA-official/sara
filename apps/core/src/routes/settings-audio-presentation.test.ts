import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import { AudioPresentationSettingsError } from '../services/AudioPresentationSettingsService'
import {
  settingsAudioPresentationRoutes,
  type AudioPresentationSettingsRouteService,
} from './settings-audio-presentation'

const tenantA = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000003'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1')
      return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = tenantA
    request.tenantRole = request.headers['x-test-admin'] === '1' ? 'admin' : 'user'
    request.user = {
      id: userId,
      tenant_id: tenantA,
      tenant_role: request.tenantRole,
      role: request.tenantRole,
    } as FastifyRequest['user']
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceSettingsAdmin: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.tenantRole !== 'admin') {
      return reply.status(403).send({ error: 'Workspace capability required' })
    }
  },
}))

const effective = {
  revision: 3,
  max_audio_upload_mb: { value: 500, default_value: 300, is_default: false, technical_max: 5120 },
  default_template: { value: 'business', default_value: 'business', is_default: true },
  instruction: { effective_text: 'x', default_text: 'x', is_default: true, max_chars: 12_000 },
  outputs: {
    value: ['pdf', 'pptx'] as Array<'pdf' | 'pptx'>,
    default_value: ['pdf', 'pptx'] as Array<'pdf' | 'pptx'>,
    is_default: true,
  },
  outline_model_profile: { value: null, is_default: true },
  outline_model: { value: null, is_default: true, profile_key: null, options: null },
  transcription_model: { value: null, is_default: true, options: null },
  outline_thinking: {
    value: 'off' as const,
    default_value: 'off' as const,
    is_default: true,
    options: ['off' as const, 'provider_default' as const],
    model: { provider: 'qwen', model: 'qwen3.8-flash' },
  },
  editor_location: '/automations?process=audio.presentation' as const,
}

describe('settingsAudioPresentationRoutes', () => {
  let app = Fastify()
  const service = {
    getEffective: vi.fn(async () => effective),
    update: vi.fn(async () => effective),
  } satisfies AudioPresentationSettingsRouteService

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    await app.register(settingsAudioPresentationRoutes, { service })
  })
  afterEach(async () => {
    await app.close()
  })

  const url = '/api/settings/audio-presentation'
  const member = { 'x-test-user': '1' }
  const admin = { 'x-test-user': '1', 'x-test-admin': '1' }

  it('lets every signed-in member read the limit, for the caller tenant only', async () => {
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401)
    const response = await app.inject({ method: 'GET', url, headers: member })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(effective)
    expect(service.getEffective).toHaveBeenCalledWith(tenantA)
  })

  it('lets only a settings admin change it', async () => {
    const payload = { expected_revision: 2, max_audio_upload_mb: 500 }
    expect((await app.inject({ method: 'PATCH', url, payload })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PATCH', url, headers: member, payload })).statusCode).toBe(
      403
    )
    expect(service.update).not.toHaveBeenCalled()
    const response = await app.inject({ method: 'PATCH', url, headers: admin, payload })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(effective)
    expect(service.update).toHaveBeenCalledWith({
      tenantId: tenantA,
      userId,
      expectedRevision: 2,
      patch: { max_audio_upload_mb: 500 },
      requestId: expect.any(String),
    })
  })

  it('passes null as "back to the default" and refuses unknown fields', async () => {
    await app.inject({
      method: 'PATCH',
      url,
      headers: admin,
      payload: {
        expected_revision: 3,
        max_audio_upload_mb: null,
        existing_transcript_mode: null,
      },
    })
    expect(service.update).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: { max_audio_upload_mb: null, existing_transcript_mode: null },
      })
    )
    const unknown = await app.inject({
      method: 'PATCH',
      url,
      headers: admin,
      payload: { expected_revision: 3, tenant_id: 'x' },
    })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().code).toBe('VALIDATION_ERROR')
  })

  it('passes template, instruction, outputs and outline profile through unchanged', async () => {
    const payload = {
      expected_revision: 3,
      default_template: 'minutes',
      instruction: 'Nur Beschlüsse.',
      outputs: ['pdf'],
      outline_model: { provider: 'qwen', model: 'qwen3.8-max' },
      outline_model_profile: null,
      outline_thinking: 'low',
    }
    const response = await app.inject({ method: 'PATCH', url, headers: admin, payload })
    expect(response.statusCode).toBe(200)
    expect(service.update).toHaveBeenCalledWith({
      tenantId: tenantA,
      userId,
      expectedRevision: 3,
      patch: {
        default_template: 'minutes',
        instruction: 'Nur Beschlüsse.',
        outputs: ['pdf'],
        outline_model: { provider: 'qwen', model: 'qwen3.8-max' },
        outline_model_profile: null,
        outline_thinking: 'low',
      },
      requestId: expect.any(String),
    })
    // A model without both halves is refused by the route, before the service sees it.
    const halfAModel = await app.inject({
      method: 'PATCH',
      url,
      headers: admin,
      payload: { expected_revision: 3, outline_model: { provider: 'qwen' } },
    })
    expect(halfAModel.statusCode).toBe(400)
    expect(halfAModel.json().code).toBe('VALIDATION_ERROR')
    const wrongType = await app.inject({
      method: 'PATCH',
      url,
      headers: admin,
      payload: { expected_revision: 3, outputs: 'pdf' },
    })
    expect(wrongType.statusCode).toBe(400)
  })

  it('answers 400 with the service message for a value above the technical ceiling', async () => {
    service.update.mockRejectedValueOnce(
      new AudioPresentationSettingsError('between 1 and 5120', 'VALIDATION_ERROR')
    )
    const response = await app.inject({
      method: 'PATCH',
      url,
      headers: admin,
      payload: { expected_revision: 3, max_audio_upload_mb: 9000 },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'between 1 and 5120', code: 'VALIDATION_ERROR' })
  })

  it('answers 409 when the settings changed in between', async () => {
    service.update.mockRejectedValueOnce(
      new TenantSettingMutationError('stale', 'STALE_SETTING_REVISION')
    )
    const response = await app.inject({
      method: 'PATCH',
      url,
      headers: admin,
      payload: { expected_revision: 1, max_audio_upload_mb: 400 },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('AUDIO_PRESENTATION_SETTINGS_REVISION_CONFLICT')
  })
})
