import { describe, expect, it } from 'vitest'

import {
  expectedCredentialRotationConfirmation,
  parseCredentialRotationOperatorArgs,
} from './rotate-tenant-credentials'

const tenantId = '10000000-0000-4000-8000-000000000001'
const actorId = '20000000-0000-4000-8000-000000000001'

describe('credential rotation operator CLI', () => {
  it('defaults to a non-mutating bounded plan', () => {
    const options = parseCredentialRotationOperatorArgs([
      '--store',
      'tenant_api_keys.key',
      '--source-version',
      'api-v1',
      '--target-version',
      'api-v2',
      '--tenant-id',
      tenantId,
    ])
    expect(options).toMatchObject({ execute: false, tenantId, allTenants: false, limit: 100 })
    expect(expectedCredentialRotationConfirmation(options)).toBe(
      `ROTATE tenant_api_keys.key api-v1->api-v2 tenant:${tenantId}`
    )
  })

  it('parses an explicitly confirmed single bounded execution batch', () => {
    const confirmation = `ROTATE tenant_api_keys.key api-v1->api-v2 tenant:${tenantId}`
    const options = parseCredentialRotationOperatorArgs([
      '--store=tenant_api_keys.key',
      '--source-version=api-v1',
      '--target-version=api-v2',
      `--tenant-id=${tenantId}`,
      `--actor-id=${actorId}`,
      '--change-ref=SEC-2026-07-21',
      '--limit=25',
      '--execute',
      `--confirm=${confirmation}`,
    ])
    expect(options).toMatchObject({
      execute: true,
      actorId,
      changeRef: 'SEC-2026-07-21',
      confirmation,
      limit: 25,
    })
  })

  it('rejects ambiguous scope, invalid bounds, and identical versions', () => {
    const base = [
      '--store=tenant_api_keys.key',
      '--source-version=api-v1',
      '--target-version=api-v2',
    ]
    expect(() =>
      parseCredentialRotationOperatorArgs([...base, `--tenant-id=${tenantId}`, '--all-tenants'])
    ).toThrow('either --tenant-id or --all-tenants')
    expect(() => parseCredentialRotationOperatorArgs([...base, '--limit=501'])).toThrow(
      'between 1 and 500'
    )
    expect(() =>
      parseCredentialRotationOperatorArgs([
        '--store=tenant_api_keys.key',
        '--source-version=api-v1',
        '--target-version=api-v1',
      ])
    ).toThrow('must differ')
  })
})
