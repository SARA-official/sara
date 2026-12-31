import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEMO_ASSET_PROCESSING_TENANT_ID } from '../config/env-loader'
import {
  HEARTBEAT_EMAIL_CANARY_DEFAULT_COHORT_SIZE,
  HEARTBEAT_EMAIL_CANARY_DEFAULT_TTL_SECONDS,
  hashHeartbeatEmailCanaryCohort,
  heartbeatEmailCanaryOperationSchema,
  isHeartbeatEmailCanaryStageAdmitted,
  readHeartbeatTenantRolloutGate,
  resolveHeartbeatTenantGateForRuntime,
  resolveHeartbeatEmailCanaryDiscoveryScope,
  resolveHeartbeatEmailCanarySnapshot,
  toHeartbeatEmailCanaryHealthSummary,
  type HeartbeatEmailCanaryStoredValueV1,
} from './rollout'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ROLLOUT_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_IDS = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']
const PREPARED_AT = '2026-08-23T20:00:00.000Z'
const EXPIRES_AT = '2026-08-23T22:00:00.000Z'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('Heartbeat runtime tenant scope', () => {
  it('admits explicit Demo tenants with the contract-bound owner first', () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', DEMO_ASSET_PROCESSING_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    const configuredGate = {
      tenantAllowlist: new Set([OTHER_TENANT_ID, DEMO_ASSET_PROCESSING_TENANT_ID]),
      allowAllTenants: false,
      defaultDenied: false,
    }

    const gate = resolveHeartbeatTenantGateForRuntime('demo', configuredGate)
    expect([...gate.tenantAllowlist]).toEqual([DEMO_ASSET_PROCESSING_TENANT_ID, OTHER_TENANT_ID])
    expect(gate).toEqual({
      tenantAllowlist: new Set([DEMO_ASSET_PROCESSING_TENANT_ID, OTHER_TENANT_ID]),
      allowAllTenants: false,
      defaultDenied: false,
    })
  })

  it('keeps Demo default-denied when its configured gate does not admit the owner tenant', () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', DEMO_ASSET_PROCESSING_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')

    expect(
      resolveHeartbeatTenantGateForRuntime('demo', {
        tenantAllowlist: new Set([OTHER_TENANT_ID]),
        allowAllTenants: false,
        defaultDenied: false,
      })
    ).toEqual({
      tenantAllowlist: new Set(),
      allowAllTenants: false,
      defaultDenied: true,
    })
  })

  it('narrows an allow-all Demo gate back to the explicitly bound owner tenant', () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', DEMO_ASSET_PROCESSING_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')

    expect(
      resolveHeartbeatTenantGateForRuntime('demo', {
        tenantAllowlist: new Set(),
        allowAllTenants: true,
        defaultDenied: false,
      })
    ).toEqual({
      tenantAllowlist: new Set([DEMO_ASSET_PROCESSING_TENANT_ID]),
      allowAllTenants: false,
      defaultDenied: false,
    })
  })

  it('fails closed when the rendered Demo owner binding is missing or mismatched', () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', '')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    const configuredGate = readHeartbeatTenantRolloutGate({
      HEARTBEAT_TENANT_ALLOWLIST: DEMO_ASSET_PROCESSING_TENANT_ID,
      HEARTBEAT_ALLOW_ALL_TENANTS: undefined,
    })
    expect(() => resolveHeartbeatTenantGateForRuntime('demo', configuredGate)).toThrow(
      /Demo asset processing requires exactly the owner tenant/
    )

    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OTHER_TENANT_ID)
    expect(() => resolveHeartbeatTenantGateForRuntime('demo', configuredGate)).toThrow(
      /Demo asset processing requires exactly the owner tenant/
    )
  })

  it('returns the original App and Dev gates unchanged without requiring Demo env', () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', '')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', '')
    const configuredGate = readHeartbeatTenantRolloutGate({
      HEARTBEAT_TENANT_ALLOWLIST: OTHER_TENANT_ID,
      HEARTBEAT_ALLOW_ALL_TENANTS: undefined,
    })

    expect(resolveHeartbeatTenantGateForRuntime('production', configuredGate)).toBe(configuredGate)
    expect(resolveHeartbeatTenantGateForRuntime('dev', configuredGate)).toBe(configuredGate)
  })
})

function storedValue(
  overrides: Partial<HeartbeatEmailCanaryStoredValueV1> = {}
): HeartbeatEmailCanaryStoredValueV1 {
  return {
    version: 1,
    rollout_id: ROLLOUT_ID,
    status: 'active',
    target_tenant_id: TENANT_ID,
    selection_policy: 'newest_spam_pending_v1',
    message_ids: [...MESSAGE_IDS],
    cohort_hash: hashHeartbeatEmailCanaryCohort(MESSAGE_IDS),
    stage_ceiling: 'spam',
    prepared_at: PREPARED_AT,
    activated_at: '2026-08-23T20:01:00.000Z',
    expires_at: EXPIRES_AT,
    killed_at: null,
    operation_history: [
      {
        operation_id: ROLLOUT_ID,
        request_hash: `sha256:${'a'.repeat(64)}`,
        operation: 'prepare',
        applied_revision: 1,
        applied_at: PREPARED_AT,
      },
    ],
    ...overrides,
  }
}

function snapshot(value: unknown, now = '2026-08-23T20:30:00.000Z') {
  return resolveHeartbeatEmailCanarySnapshot(
    { value, revision: 3, updatedAt: '2026-08-23T20:02:00.000Z' },
    new Date(now)
  )
}

describe('Heartbeat inbound-email canary rollout contract', () => {
  it('pins an immutable explicit cohort with a content hash', () => {
    const active = snapshot(storedValue())

    expect(active).toMatchObject({
      status: 'active',
      targetTenantId: TENANT_ID,
      cohortHash: hashHeartbeatEmailCanaryCohort(MESSAGE_IDS),
      cohortSize: 2,
      messageIds: MESSAGE_IDS,
    })
    expect(Object.isFrozen(active)).toBe(true)
    expect(Object.isFrozen(active.messageIds)).toBe(true)

    const changedIds = [...MESSAGE_IDS, '55555555-5555-4555-8555-555555555555']
    const tampered = snapshot(storedValue({ message_ids: changedIds }))
    expect(tampered).toMatchObject({
      status: 'invalid',
      targetTenantId: TENANT_ID,
      messageIds: [],
      invalidReason: 'stored_record_invalid',
    })
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(tampered, 'spam')).toEqual({
      mode: 'target_blocked',
      targetTenantId: TENANT_ID,
      messageIds: [],
    })
  })

  it('admits only stages at or below the active monotonic ceiling', () => {
    const gate = snapshot(storedValue({ stage_ceiling: 'gate' }))

    expect(isHeartbeatEmailCanaryStageAdmitted(gate, 'spam')).toBe(true)
    expect(isHeartbeatEmailCanaryStageAdmitted(gate, 'gate')).toBe(true)
    expect(isHeartbeatEmailCanaryStageAdmitted(gate, 'enrich')).toBe(false)
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(gate, 'gate')).toEqual({
      mode: 'target_cohort',
      targetTenantId: TENANT_ID,
      messageIds: MESSAGE_IDS,
    })
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(gate, 'feed')).toEqual({
      mode: 'target_blocked',
      targetTenantId: TENANT_ID,
      messageIds: [],
    })
  })

  it.each([
    {
      label: 'prepared',
      value: storedValue({
        status: 'prepared',
        stage_ceiling: 'spam',
        activated_at: null,
      }),
      now: '2026-08-23T20:30:00.000Z',
      status: 'prepared',
    },
    {
      label: 'expired',
      value: storedValue(),
      now: EXPIRES_AT,
      status: 'expired',
    },
    {
      label: 'killed',
      value: storedValue({
        status: 'killed',
        killed_at: '2026-08-23T20:15:00.000Z',
      }),
      now: '2026-08-23T20:30:00.000Z',
      status: 'killed',
    },
  ])('retains and blocks the target tenant for a $label record', ({ value, now, status }) => {
    const blocked = snapshot(value, now)
    expect(blocked).toMatchObject({ status, targetTenantId: TENANT_ID })
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(blocked, 'spam')).toEqual({
      mode: 'target_blocked',
      targetTenantId: TENANT_ID,
      messageIds: [],
    })
  })

  it('blocks every email lane when malformed storage has no trustworthy target', () => {
    const invalid = snapshot({ version: 1, target_tenant_id: 'not-a-uuid' })
    expect(invalid).toMatchObject({ status: 'invalid', targetTenantId: null })
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(invalid, 'spam')).toEqual({
      mode: 'block_all',
      targetTenantId: null,
      messageIds: [],
    })
  })

  it('fails closed when a stored record extends expiry beyond the two-hour preparation anchor', () => {
    const extended = snapshot(storedValue({ expires_at: '2026-08-23T23:00:00.000Z' }))

    expect(extended).toMatchObject({
      status: 'invalid',
      targetTenantId: TENANT_ID,
      expiresAt: null,
      invalidReason: 'stored_record_invalid',
    })
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(extended, 'spam')).toEqual({
      mode: 'target_blocked',
      targetTenantId: TENANT_ID,
      messageIds: [],
    })
  })

  it('projects content-free health without exact message IDs', () => {
    const health = toHeartbeatEmailCanaryHealthSummary(snapshot(storedValue()))
    expect(health).toMatchObject({
      status: 'active',
      target_tenant_id: TENANT_ID,
      cohort_size: MESSAGE_IDS.length,
      cohort_hash: hashHeartbeatEmailCanaryCohort(MESSAGE_IDS),
    })
    expect(health).not.toHaveProperty('message_ids')
    expect(JSON.stringify(health)).not.toContain(MESSAGE_IDS[0])
  })

  it('keeps the exact cohort across restart and stage promotion without refilling from arrivals', () => {
    const initial = snapshot(storedValue({ stage_ceiling: 'spam' }))
    const newArrivalId = '55555555-5555-4555-8555-555555555555'

    // A restarted worker resolves the persisted record again. Promotion changes only the ceiling;
    // no runtime message query is involved and a later arrival cannot refill the frozen cohort.
    const afterRestartAndPromotion = snapshot(storedValue({ stage_ceiling: 'feed' }))

    expect(afterRestartAndPromotion.messageIds).toEqual(initial.messageIds)
    expect(afterRestartAndPromotion.cohortHash).toBe(initial.cohortHash)
    expect(afterRestartAndPromotion.cohortSize).toBe(initial.cohortSize)
    expect(afterRestartAndPromotion.messageIds).not.toContain(newArrivalId)
    expect(resolveHeartbeatEmailCanaryDiscoveryScope(afterRestartAndPromotion, 'feed')).toEqual({
      mode: 'target_cohort',
      targetTenantId: TENANT_ID,
      messageIds: MESSAGE_IDS,
    })
  })

  it('defaults prepare to 25 messages and a two-hour TTL while rejecting wider input', () => {
    const parsed = heartbeatEmailCanaryOperationSchema.parse({
      operation: 'prepare',
      operation_id: ROLLOUT_ID,
      target_tenant_id: TENANT_ID,
      expected_revision: 0,
      reason: 'Prepare bounded inbound email canary',
    })
    expect(parsed).toMatchObject({
      cohort_size: HEARTBEAT_EMAIL_CANARY_DEFAULT_COHORT_SIZE,
      ttl_seconds: HEARTBEAT_EMAIL_CANARY_DEFAULT_TTL_SECONDS,
    })

    expect(
      heartbeatEmailCanaryOperationSchema.safeParse({
        ...parsed,
        cohort_size: 51,
      }).success
    ).toBe(false)
    expect(
      heartbeatEmailCanaryOperationSchema.safeParse({
        ...parsed,
        extra_authority: true,
      }).success
    ).toBe(false)
  })
})
