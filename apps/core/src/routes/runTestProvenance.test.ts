import type { FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const provenance = vi.hoisted(() => vi.fn((_scope: unknown, work: () => unknown) => work()))

vi.mock('../middleware/auth', () => ({
  isPlatformAdmin: (user: { is_platform_admin?: boolean } | undefined) =>
    user?.is_platform_admin === true,
}))
vi.mock('../services/logging/AuditLogService', () => ({
  runWithTestProvenance: provenance,
}))

import { withRequestRunTestProvenance } from './runTestProvenance'

const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
const userId = '18dc33a9-818a-44db-ad9f-5734de4dc306'

function request(
  tenant = tenantId,
  user = userId,
  origin: string | undefined = 'acceptance',
  admin = false,
) {
  return {
    tenantId: tenant,
    user: { id: user, is_platform_admin: admin },
    headers: {
      ...(origin === undefined ? {} : { 'x-sara-origin': origin }),
      'x-sara-test-actor': 'lane:w3a-ui',
    },
  } as unknown as FastifyRequest
}

describe('10.38 acceptance provenance for the existing synthetic test subject', () => {
  beforeEach(() => vi.clearAllMocks())

  it('allows only the exact 81d / 18dc acceptance tuple and retains its provenance', () => {
    const work = vi.fn(() => 'result')

    expect(withRequestRunTestProvenance(request(), work)).toBe('result')
    expect(work).toHaveBeenCalledOnce()
    expect(provenance).toHaveBeenCalledWith({
      tenantId,
      userId,
      run_origin: 'acceptance',
      test_actor: 'lane:w3a-ui',
    }, work)
  })

  it.each([
    ['another user', tenantId, '10000000-0000-4000-8000-000000000001', 'acceptance'],
    ['another tenant', '10000000-0000-4000-8000-000000000002', userId, 'acceptance'],
    ['missing acceptance origin', tenantId, userId, undefined],
    ['lane_test instead of acceptance', tenantId, userId, 'lane_test'],
  ])('refuses %s with 403 before running any work', (_label, tenant, user, origin) => {
    const work = vi.fn()

    // Pass undefined explicitly: this must not acquire the helper's acceptance default.
    const input = request(tenant, user)
    if (origin === undefined) delete input.headers['x-sara-origin']
    else input.headers['x-sara-origin'] = origin

    expect(() => withRequestRunTestProvenance(input, work)).toThrow(
      expect.objectContaining({ code: 'POLICY_VIOLATION', statusCode: 403 }),
    )
    expect(work).not.toHaveBeenCalled()
    expect(provenance).not.toHaveBeenCalled()
  })

  it('preserves platform-admin attribution outside the synthetic subject', () => {
    const work = vi.fn(() => 'admin')
    const input = request('10000000-0000-4000-8000-000000000002', userId, 'lane_test', true)

    expect(withRequestRunTestProvenance(input, work)).toBe('admin')
    expect(provenance).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: input.tenantId,
      run_origin: 'lane_test',
    }), work)
  })

  it('preserves normal unmarked requests without granting test attribution', () => {
    const input = request()
    input.headers = {}
    const work = vi.fn(() => 'normal')

    expect(withRequestRunTestProvenance(input, work)).toBe('normal')
    expect(provenance).toHaveBeenCalledWith(null, work)
  })
})
