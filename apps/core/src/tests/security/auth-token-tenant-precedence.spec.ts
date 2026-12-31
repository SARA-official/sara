import jwt from 'jsonwebtoken'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/env', () => ({
  env: {
    SUPABASE_JWT_SECRET: 'tenant-precedence-test-secret-long-enough',
    SUPABASE_JWT_ISSUER: 'https://auth.example.invalid/auth/v1',
    SARA_AUTH_LEGACY_HS256_ENABLED: true,
  },
}))

vi.mock('../../services/TenantAccessService', () => ({
  TenantAccessError: class TenantAccessError extends Error {
    statusCode = 403
  },
  tenantAccessService: {
    resolveTenantContext: vi.fn(),
  },
}))

vi.mock('../../services/DatabaseTenantContext', () => ({
  enterDatabaseTenantContext: vi.fn(),
}))

import { verifyToken } from '../../middleware/auth'

describe('verifyToken tenant metadata precedence', () => {
  it('prefers app_metadata.tenant_id over stale user_metadata.tenant_id', async () => {
    const token = jwt.sign(
      {
        sub: '11111111-1111-4111-8111-111111111111',
        email: 'operator@example.invalid',
        app_metadata: {
          tenant_id: '22222222-2222-4222-8222-222222222222',
        },
        user_metadata: {
          tenant_id: '33333333-3333-4333-8333-333333333333',
          full_name: 'Operator',
        },
      },
      'tenant-precedence-test-secret-long-enough',
      { issuer: 'https://auth.example.invalid/auth/v1', audience: 'authenticated' }
    )

    const user = await verifyToken(token)

    expect(user.tenant_id).toBe('22222222-2222-4222-8222-222222222222')
    expect(user.metadata?.tenant_id).toBe('22222222-2222-4222-8222-222222222222')
    expect(user.metadata?.full_name).toBe('Operator')
  })

  it('falls back to user_metadata.tenant_id when app metadata is absent', async () => {
    const token = jwt.sign(
      {
        sub: '11111111-1111-4111-8111-111111111111',
        email: 'operator@example.invalid',
        user_metadata: {
          tenant_id: '33333333-3333-4333-8333-333333333333',
        },
      },
      'tenant-precedence-test-secret-long-enough',
      { issuer: 'https://auth.example.invalid/auth/v1', audience: 'authenticated' }
    )

    const user = await verifyToken(token)

    expect(user.tenant_id).toBe('33333333-3333-4333-8333-333333333333')
    expect(user.metadata?.tenant_id).toBe('33333333-3333-4333-8333-333333333333')
  })

  it('classifies expired tokens separately from malformed tokens', async () => {
    const expired = jwt.sign(
      {
        sub: '11111111-1111-4111-8111-111111111111',
        app_metadata: { tenant_id: '22222222-2222-4222-8222-222222222222' },
      },
      'tenant-precedence-test-secret-long-enough',
      {
        expiresIn: -1,
        issuer: 'https://auth.example.invalid/auth/v1',
        audience: 'authenticated',
      }
    )

    await expect(verifyToken(expired)).rejects.toMatchObject({
      statusCode: 401,
      code: 'expired_token',
      message: 'Token expired',
    })
    await expect(verifyToken('not-a-jwt')).rejects.toMatchObject({
      statusCode: 401,
      code: 'invalid_token',
      message: 'Invalid token',
    })
  })
})
