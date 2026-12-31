import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OperationError } from '../utils/errors'

const mocks = vi.hoisted(() => ({ update: vi.fn(), get: vi.fn(), notify: vi.fn(), notifyRead: vi.fn(), wake: vi.fn(), dispatch: vi.fn() }))
vi.mock('../services/ProactiveService', async () => {
  const { proactivePatchSchema } = await import('../services/ProactivePolicy')
  return { proactivePatchSchema, ProactiveService: class { updateSettings = mocks.update; getOrInitialize = mocks.get; admitManualWake = mocks.wake } }
})
vi.mock('../services/NotificationService', () => ({ NotificationService: class {
  notifyProactiveSettingsSaveFailed = mocks.notify
  notifyProactiveReadFailed = mocks.notifyRead
} }))
vi.mock('../services/chat/ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class { dispatchNext = mocks.dispatch } }))
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: any) => {
  request.tenantId = 'authenticated-tenant'; request.user = { id: 'authenticated-owner' }
} }))
import { proactiveRoutes } from './proactive'
afterEach(() => vi.resetAllMocks())
async function save(body: unknown) {
  const app = Fastify(); await app.register(proactiveRoutes)
  try { return await app.inject({ method: 'PATCH', url: '/api/users/proactive', payload: body as any }) }
  finally { await app.close() }
}
describe('Proactive rejected-save delivery', () => {
  it('rejects overflow before settings mutation and queues only authenticated recipient-safe facts', async () => {
    mocks.notify.mockResolvedValue(true)
    const response = await save({ expected_revision: 12, patch: { wake_prompt: '🙂'.repeat(8001) } })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: 'PROACTIVE_PROMPT_TOO_LARGE', notification_queued: true,
      details: { reason: 'overLimit', field: 'wake_prompt', max_bytes: 32000, actual_bytes: 32004 },
      error: 'Proactive settings were not saved.' })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith({ tenantId: 'authenticated-tenant', userId: 'authenticated-owner',
      attemptId: expect.any(String), facts: response.json().details })
    expect(JSON.stringify(mocks.notify.mock.calls)).not.toContain('🙂')
  })
  it('does not trust a recipient alias in the request', async () => {
    mocks.notify.mockResolvedValue(true)
    const response = await save({ expected_revision: 12, userId: 'other-owner', patch: {} })
    expect(response.statusCode).toBe(400)
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.notify.mock.calls[0][0].userId).toBe('authenticated-owner')
  })
  it('keeps conflict truthful even when notification delivery fails', async () => {
    mocks.update.mockRejectedValue(new OperationError('Stale', 'PROACTIVE_STALE_REVISION', 409))
    mocks.notify.mockRejectedValue(new Error('unavailable'))
    const response = await save({ expected_revision: 11, patch: { wake_prompt: 'draft' } })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'PROACTIVE_STALE_REVISION', notification_queued: false,
      details: { reason: 'conflict' } })
  })
  it('does not claim rollback after an unknown server failure', async () => {
    mocks.update.mockRejectedValue(new Error('commit acknowledgement unavailable'))
    mocks.notify.mockResolvedValue(true)
    const response = await save({ expected_revision: 12, patch: { wake_prompt: 'draft' } })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toMatchObject({ error: 'Proactive save could not be confirmed.',
      details: { reason: 'failed' }, notification_queued: true })
    expect(response.json().error).not.toContain('were not saved')
    expect(mocks.update).toHaveBeenCalledOnce()
  })
  it('accepts the former 15169-byte copy and never invokes a sidecar after successful commit', async () => {
    mocks.update.mockResolvedValue({ config_revision: 13 })
    const response = await save({ expected_revision: 12, patch: { wake_prompt: 'a'.repeat(15169) } })
    expect(response.statusCode).toBe(200); expect(response.json()).toEqual({ config_revision: 13 })
    expect(mocks.notify).not.toHaveBeenCalled()
  })
})


describe('Proactive persistent read-failure delivery', () => {
  it('queues exactly one authenticated Bell notification after three failed reads and resets after recovery', async () => {
    mocks.get.mockRejectedValue(new Error('private provider diagnostic: password and stack must not escape'))
    mocks.notifyRead.mockResolvedValue(true)
    const app = Fastify()
    await app.register(proactiveRoutes)
    try {
      const first = await app.inject({ method: 'GET', url: '/api/users/proactive' })
      const second = await app.inject({ method: 'GET', url: '/api/users/proactive' })
      expect(first.statusCode).toBe(503)
      expect(second.statusCode).toBe(503)
      expect(mocks.notifyRead).not.toHaveBeenCalled()
      const third = await app.inject({ method: 'GET', url: '/api/users/proactive' })
      expect(third.json()).toEqual({ code: 'PROACTIVE_UNAVAILABLE', notification_queued: true })
      expect(mocks.notifyRead).toHaveBeenCalledOnce()
      expect(mocks.notifyRead).toHaveBeenCalledWith({ tenantId: 'authenticated-tenant', userId: 'authenticated-owner', attemptId: expect.any(String) })
      const attempt = mocks.notifyRead.mock.calls[0][0].attemptId
      for (let i = 0; i < 3; i += 1) {
        const later = await app.inject({ method: 'GET', url: '/api/users/proactive' })
        expect(later.statusCode).toBe(503)
        expect(later.json()).toEqual({ code: 'PROACTIVE_UNAVAILABLE', notification_queued: true })
        expect(later.body).not.toMatch(/private provider|password|stack|diagnostic/)
      }
      expect(mocks.notifyRead).toHaveBeenCalledOnce()
      mocks.get.mockResolvedValueOnce({ config_revision: 5 })
      const recovered = await app.inject({ method: 'GET', url: '/api/users/proactive' })
      expect(recovered.statusCode).toBe(200)
      expect(recovered.json()).toEqual({ config_revision: 5 })
      for (let i = 0; i < 3; i += 1) await app.inject({ method: 'GET', url: '/api/users/proactive' })
      expect(mocks.notifyRead).toHaveBeenCalledTimes(2)
      expect(mocks.notifyRead.mock.calls[1][0].attemptId).not.toBe(attempt)
      expect(JSON.stringify(mocks.notifyRead.mock.calls)).not.toContain('diagnostic')
      expect(mocks.notify).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
  it('returns only the typed status and code when the read is refused', async () => {
    mocks.get.mockRejectedValue(new OperationError('Internal session data and owner prompt text', 'PROACTIVE_LOOP_UPGRADE_REQUIRED', 409))
    const app = Fastify()
    await app.register(proactiveRoutes)
    try {
      const response = await app.inject({ method: 'GET', url: '/api/users/proactive' })
      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({ code: 'PROACTIVE_LOOP_UPGRADE_REQUIRED', notification_queued: false })
      expect(response.body).not.toMatch(/Internal|prompt|session data/)
      expect(mocks.notifyRead).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
  it('keeps the read error safe and does not retry Bell delivery on every failed read', async () => {
    mocks.get.mockRejectedValue(new Error('raw read diagnostic'))
    mocks.notifyRead.mockRejectedValue(new Error('notification transport secret'))
    const app = Fastify()
    await app.register(proactiveRoutes)
    try {
      for (let i = 0; i < 5; i += 1) {
        const response = await app.inject({ method: 'GET', url: '/api/users/proactive' })
        expect(response.statusCode).toBe(503)
        expect(response.json()).toEqual({ code: 'PROACTIVE_UNAVAILABLE', notification_queued: false })
      }
      expect(mocks.notifyRead).toHaveBeenCalledOnce()
    } finally { await app.close() }
  })
})


describe('Proactive manual wake dispatch admission', () => {
  it.each(['disabled', 'not_due', 'daily_limit', 'daily_cost_unavailable'])('does not dispatch a pending turn after %s', async status => {
    mocks.wake.mockResolvedValue({ status, wake_id: null })
    const app = Fastify(); await app.register(proactiveRoutes)
    try {
      const response = await app.inject({ method: 'POST', url: '/api/users/proactive/wake', payload: { request_key: 'TEST9.8' } })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ status, wake_id: null })
      expect(mocks.dispatch).not.toHaveBeenCalled()
      expect(mocks.get).not.toHaveBeenCalled()
      expect(mocks.wake).toHaveBeenCalledWith('authenticated-tenant', 'authenticated-owner', 'TEST9.8')
    } finally { await app.close() }
  })
  it.each(['queued', 'already_running'])('returns the durable admission without dispatching in the request for %s', async status => {
    mocks.wake.mockResolvedValue({ status, wake_id: 'wake' })
    mocks.get.mockResolvedValue({ settings: { thread_id: 'own-thread', session_id: 'own-session' } })
    const app = Fastify(); await app.register(proactiveRoutes)
    try {
      const response = await app.inject({ method: 'POST', url: '/api/users/proactive/wake', payload: { request_key: 'TEST9.8' } })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ status, wake_id: 'wake' })
      expect(mocks.wake).toHaveBeenCalledWith('authenticated-tenant', 'authenticated-owner', 'TEST9.8')
      expect(mocks.get).not.toHaveBeenCalled()
      expect(mocks.dispatch).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
})
