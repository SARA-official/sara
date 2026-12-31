import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../tests/repositoryPath'
import { resolveIntegrationRequestTenant } from './integration-tenant-context'

const routeDirectory = repositoryPath('apps/core/src/routes')

describe('OAuth integration request tenant context', () => {
  it('uses the selected membership tenant before a legacy user tenant', () => {
    expect(
      resolveIntegrationRequestTenant({
        tenantId: 'selected-membership-tenant',
        user: { tenant_id: 'legacy-default-tenant' },
      })
    ).toBe('selected-membership-tenant')
  })

  it('uses the user tenant only as a compatibility fallback', () => {
    expect(resolveIntegrationRequestTenant({ user: { tenant_id: 'legacy-default-tenant' } })).toBe(
      'legacy-default-tenant'
    )
    expect(resolveIntegrationRequestTenant({})).toBeNull()
  })

  it.each([
    ['google', 10],
    ['microsoft', 8],
  ] as const)(
    'wires every %s tenant-scoped handler through the selected-tenant resolver',
    async (provider, expectedUses) => {
      const source = await readFile(
        path.join(routeDirectory, `integrations-${provider}.ts`),
        'utf8'
      )

      expect(source).not.toContain('request.user?.tenant_id || request.tenantId')
      expect(source.match(/resolveIntegrationRequestTenant\(request\)/gu)).toHaveLength(
        expectedUses
      )
    }
  )
})
