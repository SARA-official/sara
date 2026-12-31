import type { FastifyRequest } from 'fastify'

export function testFastifyRequest(
  tenantId: string,
  userId: string,
  requestId = 'request-1'
): FastifyRequest {
  return { id: requestId, tenantId, user: { id: userId } } as unknown as FastifyRequest
}
