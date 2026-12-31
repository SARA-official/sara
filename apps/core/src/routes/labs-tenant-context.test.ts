import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../tests/repositoryPath'
import { resolveLabsTenantId } from './labs-tenant-context'

const routeDirectory = repositoryPath('apps/core/src/routes')

describe('Labs request tenant context', () => {
  it('uses the selected request tenant for a user with another legacy tenant', () => {
    expect(
      resolveLabsTenantId({
        tenantId: 'selected-tenant',
        user: { tenant_id: 'legacy-tenant' } as never,
      })
    ).toBe('selected-tenant')
  })

  it('keeps the compatibility fallback only when no selected request tenant exists', () => {
    expect(
      resolveLabsTenantId({
        tenantId: undefined,
        user: { tenant_id: 'legacy-tenant' } as never,
      })
    ).toBe('legacy-tenant')
  })

  it.each(['knowledge-lab.ts', 'routing-workbench.ts'])(
    'wires %s through the selected-tenant resolver',
    async (routeFile) => {
      const source = await readFile(path.join(routeDirectory, routeFile), 'utf8')
      expect(source).toContain('resolveLabsTenantId')
      expect(source).not.toContain('request.user?.tenant_id || request.tenantId')
    }
  )
})
