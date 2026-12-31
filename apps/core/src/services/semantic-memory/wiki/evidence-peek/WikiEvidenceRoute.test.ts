import type { ObjectWikiPage } from '@sara/contracts'
import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import type { ObjectWikiReadInput } from '../ObjectWikiProjectionService'

vi.mock('../../../../middleware/auth', () => ({
  requirePlatformAdmin: async () => { throw new Error('Unexpected platform-admin route in evidence GET test') },
  setProtectedResponseNoStore: vi.fn(),
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-tenant-id'] !== '00000000-0000-4000-8000-000000000001') {
      reply.status(401).send({ status: 'error' })
      return
    }
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' } as FastifyRequest['user']
  },
}))

vi.mock('../../../atomic-units/ObjectWikiProjectionRuntime', () => ({
  getObjectWikiProjectionService: () => {
    throw new Error('runtime unexpectedly composed')
  },
  getObjectWikiItemActionService: () => {
    throw new Error('runtime unexpectedly composed')
  },
}))

import { objectWikiRoutes } from '../../../../routes/object-wiki'

const contactId = '00000000-0000-4000-8000-000000000003'
const projectionId = '00000000-0000-4000-8000-000000000004'
const sourceId = '00000000-0000-4000-8000-000000000005'
const page = {
  projection: { projection_id: projectionId },
  sections: [],
} as unknown as ObjectWikiPage
const path = `/api/knowledge/wiki/contact/${contactId}/items/wi_claim/evidence?projection_id=${projectionId}&source_ref=email_message:${sourceId}`

describe('Wiki evidence route', () => {
  it.each(['contact', 'user'] as const)('requires auth and canonical actor-scoped %s page admission before evidence', async objectType => {
    const objectId = objectType === 'user' ? '00000000-0000-4000-8000-000000000002' : contactId
    const evidencePath = path.replace('/contact/' + contactId, '/' + objectType + '/' + objectId)
    const readPage = vi.fn(async (_input: ObjectWikiReadInput) => page)
    const readEvidence = vi.fn(async () => ({
      status: 'unavailable' as const,
      reason: 'source_unavailable' as const,
    }))
    const app = Fastify()
    await app.register(objectWikiRoutes, {
      service: { read: readPage },
      evidence: { read: readEvidence },
    })
    expect((await app.inject({ method: 'GET', url: evidencePath })).statusCode).toBe(401)
    expect(readPage).not.toHaveBeenCalled()
    const response = await app.inject({
      method: 'GET',
      url: evidencePath,
      headers: { 'x-test-tenant-id': '00000000-0000-4000-8000-000000000001' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'unavailable', reason: 'source_unavailable' })
    expect(readPage).toHaveBeenCalledWith({
      tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000002',
      objectType,
      objectId,
      language: 'en',
    })
    expect(readEvidence).toHaveBeenCalledWith({
      page,
      tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000002',
      projectionId,
      itemKey: 'wi_claim',
      sourceRef: `email_message:${sourceId}`,
    })
    await app.close()
  })

  it('accepts cited chat sources and keeps authentication and query identity closed', async () => {
    const readPage = vi.fn(async (_input: ObjectWikiReadInput) => page)
    const readEvidence = vi.fn(async () => ({
      status: 'unavailable' as const, reason: 'not_cited' as const,
    }))
    const app = Fastify()
    await app.register(objectWikiRoutes, { service: { read: readPage }, evidence: { read: readEvidence } })
    const headers = { 'x-test-tenant-id': '00000000-0000-4000-8000-000000000001' }
    const chatPath = path.replace('email_message:', 'chat_message:')
    expect((await app.inject({ method: 'GET', url: chatPath })).statusCode).toBe(401)
    expect(readPage).not.toHaveBeenCalled()
    const result = await app.inject({ method: 'GET', url: chatPath, headers })
    expect(result.statusCode).toBe(200)
    expect(readEvidence).toHaveBeenCalledWith({
      page, tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000002', projectionId,
      itemKey: 'wi_claim', sourceRef: 'chat_message:' + sourceId,
    })
    readEvidence.mockClear()
    for (const invalid of [
      chatPath.replace('chat_message:', 'file:'),
      chatPath.replace(sourceId, 'invalid'),
      chatPath + '&user_id=' + sourceId,
      chatPath + '&tenant_id=' + sourceId,
    ]) {
      expect((await app.inject({ method: 'GET', url: invalid, headers })).statusCode).toBe(400)
    }
    expect(readEvidence).not.toHaveBeenCalled()
    await app.close()
  })

})
