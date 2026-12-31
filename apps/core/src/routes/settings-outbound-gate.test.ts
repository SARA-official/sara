import Fastify from 'fastify'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { settingsOutboundGateRoutes } from './settings-outbound-gate'

vi.mock('../config/database', () => ({ getDatabase: () => ({ verifiedDatabase: true }) }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!['Bearer human', 'Bearer member'].includes(request.headers.authorization))
      return reply.status(401).send({ error: 'Unauthorized' })
    request.user = { id: 'verified-human' }; request.tenantId = 'verified-tenant'
    request.tenantRole = request.headers.authorization === 'Bearer human' ? 'admin' : 'user'
  },
  setProtectedResponseNoStore: () => undefined,
  requirePlatformAdmin: () => undefined,
}))
vi.mock('../security/serviceRoleKey', () => ({
  requestPresentsServiceRoleKey: (request: any) => request.headers.authorization === 'Bearer service-key',
}))

const value = { mode: 'own_addresses_only' as const, hard_off: false, readable: true, updated_by: 'verified-human', updated_at: '2026-11-03T21:35:00.000Z' }

describe('human-only outbound gate Settings API', () => {
  it('derives tenant/actor from authenticated membership and strictly accepts only mode', async () => {
    const app = Fastify()
    const read = vi.fn(async () => value), write = vi.fn(async () => value)
    await app.register(settingsOutboundGateRoutes, { read, write })
    expect((await app.inject({ method: 'PUT', url: '/api/settings/outbound-gate', payload: { mode: 'off' } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PUT', url: '/api/settings/outbound-gate', headers: { authorization: 'Bearer member' }, payload: { mode: 'off' } })).statusCode).toBe(403)
    const headers = { authorization: 'Bearer human' }
    for (const payload of [{ mode: 'invalid' }, { mode: 'off', tenantId: 'other' }, { mode: 'normal', userId: 'forged' }])
      expect((await app.inject({ method: 'PUT', url: '/api/settings/outbound-gate', headers, payload })).statusCode).toBe(400)
    expect(write).not.toHaveBeenCalled()
    const changed = await app.inject({ method: 'PUT', url: '/api/settings/outbound-gate', headers, payload: { mode: 'own_addresses_only' } })
    expect(changed.statusCode).toBe(200); expect(changed.json()).toEqual(value)
    expect(write).toHaveBeenCalledWith({ verifiedDatabase: true }, { tenantId: 'verified-tenant', userId: 'verified-human', mode: 'own_addresses_only' })
    expect((await app.inject({ method: 'GET', url: '/api/settings/outbound-gate', headers })).json()).toEqual(value)
    expect(read).toHaveBeenCalledWith({ verifiedDatabase: true }, 'verified-tenant')
    await app.close()
  })
  it.each([
    [{ authorization: 'Bearer service-key' }, 'service_key'],
    [{ authorization: 'Bearer human', 'x-service-role-key': 'presented' }, 'service_key'],
    [{ authorization: 'Bearer human', 'x-actor-type': 'ai_employee' }, 'agent_context'],
    [{ authorization: 'Bearer human', 'x-source': 'canonical-agent:task' }, 'agent_context'],
    [{ authorization: 'Bearer human', 'x-source': 'tool_broker' }, 'tool_broker'],
  ] as const)('refuses a non-human context and logs the refusal: %j', async (headers, reason) => {
    const logs: any[] = []
    const app = Fastify({ logger: { stream: { write: (line: string) => { logs.push(JSON.parse(line)) } } } })
    const write = vi.fn(async () => value), read = vi.fn(async () => value)
    await app.register(settingsOutboundGateRoutes, { read, write })
    const response = await app.inject({ method: 'PUT', url: '/api/settings/outbound-gate', headers, payload: { mode: 'normal' } })
    expect(response.statusCode).toBe(403)
    expect(write).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled()
    expect(logs.some(event => event.event === 'outbound.gate.setting.denied' && event.reason_code === reason)).toBe(true)
    await app.close()
  })
  it('has no setting key in the existing proposal or worker patch write surfaces', () => {
    const root = new URL('../../../../', import.meta.url)
    for (const path of ['apps/core/src/routes/settings-proposals.ts', 'apps/core/src/services/PlatformRuntimeSettingsService.ts']) {
      const source = readFileSync(new URL(path, root), 'utf8')
      for (const key of ['outbound_hard_gate', 'outboundGate', 'outbound-gate']) expect(source).not.toContain(key)
    }
  })
})
