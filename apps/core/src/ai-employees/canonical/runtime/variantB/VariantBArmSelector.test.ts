import { describe, expect, it } from 'vitest'
import { resolveVariantBContextArm, variantBArmCapabilities } from './flag'

const arms = {
  VARIANT_B_TEST_USER_ARMS: 'test-account-b=B,test-account-c=C,test-account-a=A,owner-user=B,unknown-arm=Z',
}

describe('Variant B test-account arm selector (RED first)', () => {
  it('gives arm B only to the explicitly named test account; owner and non-test accounts stay A', () => {
    expect(resolveVariantBContextArm({ userId: 'test-account-b', environment: arms })).toBe('B')
    expect(resolveVariantBContextArm({ userId: 'owner-user', owner: true, environment: arms })).toBe('A')
    expect(resolveVariantBContextArm({
      userId: 'owner-user',
      environment: { ...arms, SARA_TURN_ENTRY_OWNER_USER_ID: 'owner-user' },
    })).toBe('A')
    // Owner in the test map with no owner env: the canonical owner/admin role still keeps A.
    expect(resolveVariantBContextArm({
      userId: 'owner-user',
      role: 'admin',
      environment: { VARIANT_B_TEST_USER_ARMS: 'owner-user=B,test-account-b=B' },
    })).toBe('A')
    expect(resolveVariantBContextArm({
      userId: 'owner-user',
      role: 'owner',
      environment: { VARIANT_B_TEST_USER_ARMS: 'owner-user=B' },
    })).toBe('A')
    expect(resolveVariantBContextArm({
      userId: 'owner-user',
      isPlatformAdmin: true,
      environment: arms,
    })).toBe('A')
    expect(resolveVariantBContextArm({
      userId: 'test-account-b',
      role: 'user',
      environment: arms,
    })).toBe('B')
    expect(resolveVariantBContextArm({ userId: 'regular-user', environment: arms })).toBe('A')
    expect(resolveVariantBContextArm({ userId: 'owner-user', environment: arms })).toBe('B')
    expect(resolveVariantBContextArm({ environment: arms })).toBe('A')
  })

  it('keeps A as default when the environment or arm is missing, and never turns an unknown arm into B', () => {
    expect(resolveVariantBContextArm({ userId: 'test-account-b' })).toBe('A')
    expect(resolveVariantBContextArm({ userId: 'test-account-b', environment: {} })).toBe('A')
    expect(resolveVariantBContextArm({ userId: 'unknown-arm', environment: arms })).toBe('A')
    expect(resolveVariantBContextArm({ userId: 'test-account-a', environment: arms })).toBe('A')
    expect(resolveVariantBContextArm({ userId: 'test-account-c', environment: arms })).toBe('C')
    expect(resolveVariantBContextArm({
      userId: 'test-account-b',
      environment: { VARIANT_B_TEST_USER_ARMS: '{not-json' },
    })).toBe('A')
  })

  it('supports an explicit test-account id list with one arm and rejects an unknown or missing arm', () => {
    const env = { VARIANT_B_TEST_USER_IDS: 'test-account-b,test-account-c', VARIANT_B_TEST_ARM: 'B' }
    expect(resolveVariantBContextArm({ userId: 'test-account-b', environment: env })).toBe('B')
    expect(resolveVariantBContextArm({ userId: 'test-account-c', environment: env })).toBe('B')
    expect(resolveVariantBContextArm({ userId: 'regular-user', environment: env })).toBe('A')
    expect(resolveVariantBContextArm({ userId: 'owner-user', owner: true, environment: env })).toBe('A')
    expect(resolveVariantBContextArm({
      userId: 'test-account-b',
      environment: { VARIANT_B_TEST_USER_IDS: 'test-account-b', VARIANT_B_TEST_ARM: 'X' },
    })).toBe('A')
    expect(resolveVariantBContextArm({
      userId: 'test-account-b',
      environment: { VARIANT_B_TEST_USER_IDS: 'test-account-b' },
    })).toBe('A')
  })

  it('keeps arm C as minimal prompt without prewarm and arm A as the default injection', () => {
    expect(variantBArmCapabilities('A')).toEqual({ minimalPrompt: false, prewarm: false, onDemandGate: false })
    expect(variantBArmCapabilities('B')).toEqual({ minimalPrompt: true, prewarm: true, onDemandGate: true })
    expect(variantBArmCapabilities('C')).toEqual({ minimalPrompt: true, prewarm: false, onDemandGate: false })
  })
})
