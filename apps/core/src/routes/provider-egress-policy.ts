import type { FastifyInstance } from 'fastify'
import { requireAuth, requireTenantAdmin } from '../middleware/auth'
import { providerEgressPolicyService } from '../services/ProviderEgressPolicyService'

/**
 * The protection `providerFetch` applies to every provider request (services/providerEgress.ts).
 * These are facts about code, not settings: no row, route or role can switch them off globally.
 * The only thing that loosens one of them is an exception row for one exact endpoint.
 */
const FIXED_PROTECTION = [
  'private_and_reserved_addresses_blocked',
  'metadata_endpoints_blocked',
  'https_required',
  'standard_port_required',
  'url_credentials_rejected',
] as const

/**
 * Read-only owner surface for the provider egress policy (audit T008, read half).
 *
 * There is deliberately no mutating route here: `provider_endpoint_policy` is read-only for the
 * application role (forced row security, SELECT policy only). Changing it is a platform-operator
 * act that the app cannot perform yet; see docs/progress/egress-policy-surface-2026-10-08.md.
 */
export async function providerEgressPolicyRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/settings/provider-egress-policy',
    {
      preHandler: [requireAuth, requireTenantAdmin],
      schema: {
        tags: ['settings'],
        summary: 'Read the effective provider egress policy of the current tenant',
      },
    },
    async (request, reply) => {
      if (!request.tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }
      reply.header('cache-control', 'private, no-store')
      try {
        const exceptions = await providerEgressPolicyService.listForTenant(request.tenantId)
        return reply.send({
          schema: 'sara.provider-egress-policy.read.v1',
          tenant_id: request.tenantId,
          fixed_protection: FIXED_PROTECTION,
          exceptions,
          mutation: { available_in_app: false, authority: 'platform_operator' },
        })
      } catch (error) {
        request.log.error({ error }, 'Failed to load provider egress policy')
        return reply.status(500).send({ error: 'Failed to load provider egress policy' })
      }
    }
  )
}
