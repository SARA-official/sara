import { describe, expect, it } from 'vitest'

import type { PermissionStoreQueryable } from './effective-grants'
import {
  createPermissionReauthorizationPort,
  type PermissionReauthorizationDecision,
} from './reauthorization'

/**
 * The store-backed reauthorization port without a database: what it answers for each store state.
 * The database half (real `plugin_effective_grants`, deny wins, epoch bumps) is
 * `runner-host/dev-control-storage.integration.test.ts`.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const INSTALLATION = '22222222-2222-4222-8222-222222222222'
const PLUGIN = '33333333-3333-4333-8333-333333333333'
const RELEASE = '44444444-4444-4444-8444-444444444444'
const USER = '55555555-5555-4555-8555-555555555555'

interface StoreState {
  readonly row?: {
    readonly installation_state?: string
    readonly active_release_id?: string | null
    readonly permission_epoch?: string
    readonly granted_scopes?: string[]
  } | null
  readonly declared?: string[]
}

const store = (state: StoreState, seen: { actor?: unknown } = {}): PermissionStoreQueryable => ({
  query: async (text, values) => {
    if (text.includes('store_present')) {
      return { rows: [{ context_tenant_id: TENANT, store_present: true }] }
    }
    if (text.includes('plugin_effective_grants')) {
      seen.actor = values[1]
      if (state.row === null) return { rows: [] }
      return {
        rows: [
          {
            tenant_id: TENANT,
            installation_id: INSTALLATION,
            installation_state: state.row?.installation_state ?? 'active',
            active_release_id:
              state.row?.active_release_id === undefined ? RELEASE : state.row.active_release_id,
            permission_epoch: state.row?.permission_epoch ?? '3',
            granted_scopes: state.row?.granted_scopes ?? ['storage.query'],
          },
        ],
      }
    }
    return {
      rows: (state.declared ?? ['storage.query', 'storage.transaction']).map((key) => ({ key })),
    }
  },
})

const reauthorize = async (
  state: StoreState,
  overrides: { epoch?: number; permission?: string; actor?: unknown } = {},
  seen: { actor?: unknown } = {}
) => {
  const decisions: PermissionReauthorizationDecision[] = []
  const tenants: string[] = []
  const port = createPermissionReauthorizationPort({
    withTenant: async (tenantId, _signal, body) => {
      tenants.push(tenantId)
      return body(store(state, seen))
    },
    onDecision: (decision) => decisions.push(decision),
  })
  const result = await port.reauthorize({
    subject: {
      tenantId: TENANT,
      installationId: INSTALLATION,
      pluginId: PLUGIN,
      pluginSlug: 'dev-control',
      actor: (overrides.actor ?? { actor_id: null, actor_type: 'system', scopes: [] }) as never,
      permissionEpoch: overrides.epoch ?? 3,
      dispatchId: '66666666-6666-4666-8666-666666666666',
      attemptId: '77777777-7777-4777-8777-777777777777',
    },
    permission: overrides.permission ?? 'storage.query',
    signal: new AbortController().signal,
  })
  expect(tenants).toEqual([TENANT])
  return { result, decision: decisions[0] }
}

describe('store-backed permission reauthorization', () => {
  it('allows a declared, effective scope at the held epoch', async () => {
    const { result, decision } = await reauthorize({})
    expect(result).toMatchObject({
      decision: 'allow',
      permissionEpoch: 3,
      declared: true,
      granted: true,
      revoked: false,
      pluginId: PLUGIN,
    })
    expect(decision?.reason).toBe('allowed')
  })

  it('reports the CURRENT epoch and denies when it moved', async () => {
    const { result, decision } = await reauthorize({ row: { permission_epoch: '4' } })
    expect(result).toMatchObject({ decision: 'deny', permissionEpoch: 4 })
    expect(decision).toMatchObject({ reason: 'stale_epoch', heldEpoch: 3, currentEpoch: 4 })
  })

  it('denies a declared scope the store does not grant (deny wins in SQL)', async () => {
    const { result, decision } = await reauthorize({}, { permission: 'storage.transaction' })
    expect(result).toMatchObject({ decision: 'deny', declared: true, granted: false })
    expect(decision?.reason).toBe('not_granted')
  })

  it('denies an undeclared scope', async () => {
    const { result } = await reauthorize(
      { row: { granted_scopes: [] }, declared: [] },
      { permission: 'storage.query' }
    )
    expect(result).toMatchObject({ decision: 'deny', declared: false, granted: false })
  })

  it('denies an installation the tenant cannot see, and one without an active release', async () => {
    expect((await reauthorize({ row: null })).decision?.reason).toBe('installation_not_visible')
    const noRelease = await reauthorize({ row: { active_release_id: null, granted_scopes: [] } })
    expect(noRelease.result.decision).toBe('deny')
    expect(noRelease.decision?.reason).toBe('no_active_release')
  })

  it('passes a user actor to the store so user denies apply, and none for a system actor', async () => {
    const seen: { actor?: unknown } = {}
    await reauthorize({}, { actor: { actor_id: USER, actor_type: 'user', scopes: [] } }, seen)
    expect(seen.actor).toBe(USER)
    await reauthorize({}, {}, seen)
    expect(seen.actor).toBeNull()
  })

  it('fails closed when the store is unavailable', async () => {
    const port = createPermissionReauthorizationPort({
      withTenant: async (_tenant, _signal, body) =>
        body({
          query: async () => ({ rows: [{ context_tenant_id: TENANT, store_present: false }] }),
        }),
    })
    await expect(
      port.reauthorize({
        subject: {
          tenantId: TENANT,
          installationId: INSTALLATION,
          pluginId: PLUGIN,
          pluginSlug: 'dev-control',
          actor: { actor_id: null, actor_type: 'system', scopes: [] } as never,
          permissionEpoch: 3,
          dispatchId: '66666666-6666-4666-8666-666666666666',
          attemptId: '77777777-7777-4777-8777-777777777777',
        },
        permission: 'storage.query',
        signal: new AbortController().signal,
      })
    ).rejects.toThrow(/plugin_effective_grants is not installed/u)
  })
})
