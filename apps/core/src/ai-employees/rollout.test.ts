import { describe, expect, it } from 'vitest'
import {
  TASK_SESSIONS_CANONICAL_LOOP_GATE,
  isTaskSessionsCanonicalLoopEnabledForTenant,
  readTaskSessionsCanonicalLoopRolloutGate,
} from './rollout'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'

describe(`${TASK_SESSIONS_CANONICAL_LOOP_GATE} rollout gate`, () => {
  it('is default-denied when nothing is configured', () => {
    const gate = readTaskSessionsCanonicalLoopRolloutGate({})
    expect(gate.defaultDenied).toBe(true)
    expect(gate.allowAllTenants).toBe(false)
    expect(gate.tenantAllowlist.size).toBe(0)
    expect(isTaskSessionsCanonicalLoopEnabledForTenant(tenantA, {})).toBe(false)
  })

  it('does not widen itself when the allowlist is empty', () => {
    // Unlike `isTenantAllowedByCanary`, an empty allowlist must mean "nobody", never "everybody".
    expect(
      isTaskSessionsCanonicalLoopEnabledForTenant(tenantA, {
        TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: '  ,  ',
      })
    ).toBe(false)
  })

  it('allows only the listed tenants', () => {
    const envSource = {
      TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: `${tenantA} , ${tenantB}`,
    }
    expect(isTaskSessionsCanonicalLoopEnabledForTenant(tenantA, envSource)).toBe(true)
    expect(isTaskSessionsCanonicalLoopEnabledForTenant(tenantB, envSource)).toBe(true)
    expect(
      isTaskSessionsCanonicalLoopEnabledForTenant('33333333-3333-4333-8333-333333333333', envSource)
    ).toBe(false)
  })

  it('honours the allow-all escape hatch', () => {
    for (const raw of ['1', 'true', 'yes', 'on', 'TRUE']) {
      expect(
        isTaskSessionsCanonicalLoopEnabledForTenant(tenantA, {
          TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS: raw,
        })
      ).toBe(true)
    }
    for (const raw of ['0', 'false', 'no', 'off', '']) {
      expect(
        isTaskSessionsCanonicalLoopEnabledForTenant(tenantA, {
          TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS: raw,
        })
      ).toBe(false)
    }
  })

  it('denies an empty tenant id even when an allowlist exists', () => {
    expect(
      isTaskSessionsCanonicalLoopEnabledForTenant('', {
        TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: tenantA,
      })
    ).toBe(false)
  })

  it('is isolated from the Heartbeat tenant gate', () => {
    expect(
      isTaskSessionsCanonicalLoopEnabledForTenant(tenantA, {
        HEARTBEAT_TENANT_ALLOWLIST: tenantA,
        HEARTBEAT_ALLOW_ALL_TENANTS: 'true',
      })
    ).toBe(false)
  })
})
