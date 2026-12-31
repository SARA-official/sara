import { describe, expect, it, vi } from 'vitest'

import { sha256CanonicalJson } from '@sara/plugin-contracts'

import type { EffectiveGrants, PermissionStoreQueryable } from '../permissions/effective-grants'

import {
  PLUGIN_CLAIM_GRANTS_REFUSED,
  buildDevelopmentClaim,
  developmentStandInGrants,
  resolveClaimGrants,
  type ClaimBuildInput,
} from './claim'
import { MVP_LIGHT_PROBE_PLUGIN, type DevelopmentPluginRelease } from './release-bundle'

vi.spyOn(console, 'warn').mockImplementation(() => undefined)

const identity = MVP_LIGHT_PROBE_PLUGIN
const ids = identity.ids
const digest = 'a'.repeat(64)

const release = {
  identity,
  bundleRoot: '/nonexistent',
  backendEntrypoint: identity.bundleEntrypoint,
  backendEntrypointSha256: digest,
  bundleSha256: digest,
  contentTreeSha256: digest,
  manifestSha256: digest,
  attestation: {},
  attestationSha256: digest,
} as unknown as DevelopmentPluginRelease

const grants = (overrides: Partial<EffectiveGrants> = {}): EffectiveGrants => ({
  tenant_id: ids.tenant,
  installation_id: ids.installation,
  installation_state: 'active',
  active_release_id: ids.release,
  permission_epoch: 7,
  granted_scopes: ['contacts.read'],
  ...overrides,
})

const build = (effective: EffectiveGrants): ClaimBuildInput => ({
  release,
  input: { triggered_by: 'claim-test' },
  now: new Date('2026-09-28T10:00:00.000Z'),
  runnerId: 'runner-test',
  claimToken: 'b'.repeat(64),
  leaseDurationMs: 30_000,
  deadlineMs: 30_000,
  scratchQuotaBytes: 1024,
  scratchQuotaFiles: 4,
  grants: effective,
})

/** A permission store that answers the port's preflight and then one effective-grants read. */
const store = (rows: Record<string, unknown>[]) => {
  const calls: { text: string; values: readonly unknown[] }[] = []
  const db: PermissionStoreQueryable = {
    async query(text, values) {
      calls.push({ text, values })
      if (calls.length === 1) {
        return { rows: [{ context_tenant_id: ids.tenant, store_present: true }] }
      }
      return { rows }
    },
  }
  return { db, calls }
}

const storeRow = (overrides: Record<string, unknown> = {}) => ({
  tenant_id: ids.tenant,
  installation_id: ids.installation,
  installation_state: 'active',
  active_release_id: ids.release,
  permission_epoch: '7',
  granted_scopes: ['contacts.read'],
  ...overrides,
})

describe('buildDevelopmentClaim with effective grants', () => {
  it('propagates the store epoch into every record the runner compares', () => {
    const claim = buildDevelopmentClaim(build(grants({ permission_epoch: 42 })))
    const snapshot = claim.invocation.permission_snapshot
    expect(snapshot.permission_epoch).toBe(42)
    expect(claim.dispatch.permission_epoch).toBe(42)
    expect(claim.dispatchEnvelope.permission_epoch).toBe(42)
    expect(claim.dispatchEnvelope.capability_scope.permission_epoch).toBe(42)
    expect(snapshot.snapshot_sha256).toBe(
      sha256CanonicalJson({
        declared: ['contacts.read'],
        effective_capabilities: ['contacts.read'],
        permission_epoch: 42,
      })
    )
    expect(claim.dispatch.capability_snapshot_sha256).toBe(snapshot.snapshot_sha256)
    expect(claim.invocation.launch_authorization.permission_snapshot_sha256).toBe(
      snapshot.snapshot_sha256
    )
  })

  it('grants exactly the post-deny scopes and nothing the actor carries', () => {
    const claim = buildDevelopmentClaim(
      build(grants({ granted_scopes: ['contacts.write', 'contacts.read'] }))
    )
    const snapshot = claim.invocation.permission_snapshot
    expect(snapshot.effective_capabilities).toEqual(['contacts.read', 'contacts.write'])
    expect(snapshot.declared).toEqual(['contacts.read', 'contacts.write'])
    expect(snapshot.actor_scopes).toEqual([])
    expect(claim.invocation.actor.scopes).toEqual([])
  })

  it.each([
    ['another tenant', { tenant_id: '11111111-1111-4111-8111-111111111111' }],
    ['another installation', { installation_id: '33333333-3333-4333-8333-333333333333' }],
    ['another release', { active_release_id: '44444444-4444-4444-8444-444444444444' }],
    ['no active release', { active_release_id: null }],
    ['a disabled installation', { installation_state: 'disabled', granted_scopes: [] }],
    ['a zero epoch', { permission_epoch: 0 }],
  ])('refuses grants for %s', (_label, overrides) => {
    expect(() =>
      buildDevelopmentClaim(build(grants(overrides as Partial<EffectiveGrants>)))
    ).toThrow(expect.objectContaining({ code: PLUGIN_CLAIM_GRANTS_REFUSED }))
  })

  it('carries core_event into all three records when asked, and test otherwise', () => {
    const event = buildDevelopmentClaim({ ...build(grants()), invocationType: 'core_event' })
    expect(event.invocation.invocation_type).toBe('core_event')
    expect(event.dispatch.invocation_type).toBe('core_event')
    expect(event.dispatchEnvelope.invocation_type).toBe('core_event')
    const fallback = buildDevelopmentClaim(build(grants()))
    expect(fallback.invocation.invocation_type).toBe('test')
    expect(fallback.dispatch.invocation_type).toBe('test')
    expect(fallback.dispatchEnvelope.invocation_type).toBe('test')
  })

  it('keeps the development stand-in at epoch 1 with no scopes', () => {
    const claim = buildDevelopmentClaim(build(developmentStandInGrants(identity)))
    expect(claim.invocation.permission_snapshot.permission_epoch).toBe(1)
    expect(claim.invocation.permission_snapshot.effective_capabilities).toEqual([])
    expect(claim.dispatch.permission_epoch).toBe(1)
  })
})

describe('resolveClaimGrants', () => {
  it('reads the installation row with the acting user so user-level denies apply', async () => {
    const { db, calls } = store([storeRow({ permission_epoch: '9' })])
    const result = await resolveClaimGrants(db, identity, 'user-1')
    expect(result.permission_epoch).toBe(9)
    expect(calls[1]?.values).toEqual([ids.installation, 'user-1'])
    const claim = buildDevelopmentClaim(build(result))
    expect(claim.dispatch.permission_epoch).toBe(9)
  })

  it('deny wins: a scope the store withholds never reaches the claim', async () => {
    // The store returns the post-deny set; contacts.write was allowed but denied for the actor.
    const { db } = store([storeRow({ granted_scopes: ['contacts.read'] })])
    const claim = buildDevelopmentClaim(build(await resolveClaimGrants(db, identity, 'user-1')))
    expect(claim.invocation.permission_snapshot.effective_capabilities).not.toContain(
      'contacts.write'
    )
    expect(claim.invocation.permission_snapshot.declared).not.toContain('contacts.write')
  })

  it('fails closed when the installation has no row', async () => {
    const { db } = store([])
    await expect(resolveClaimGrants(db, identity)).rejects.toMatchObject({
      code: PLUGIN_CLAIM_GRANTS_REFUSED,
      statusCode: 403,
    })
  })

  it('fails closed when the permission store is absent', async () => {
    const db: PermissionStoreQueryable = {
      async query() {
        return { rows: [{ context_tenant_id: ids.tenant, store_present: false }] }
      },
    }
    await expect(resolveClaimGrants(db, identity)).rejects.toMatchObject({
      code: 'PLUGIN_PERMISSION_STORE_UNAVAILABLE',
    })
  })
})
