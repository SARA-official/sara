import { describe, expect, it } from 'vitest'

import {
  PLUGIN_PERMISSION_AUTHORITY_MISMATCH,
  PLUGIN_PERMISSION_STORE_UNAVAILABLE,
  readEffectiveGrants,
  type PermissionStoreQueryable,
} from './effective-grants'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const installationId = '33333333-3333-4333-8333-333333333333'
const releaseId = '44444444-4444-4444-8444-444444444444'

const row = (overrides: Record<string, unknown> = {}) => ({
  tenant_id: tenantId,
  installation_id: installationId,
  installation_state: 'active',
  active_release_id: releaseId,
  permission_epoch: '7',
  granted_scopes: ['contacts.write', 'contacts.read'],
  ...overrides,
})

type Step = { rows: Record<string, unknown>[] } | { error: { code: string } }

const scripted = (...steps: Step[]) => {
  const calls: { text: string; values: readonly unknown[] }[] = []
  const db: PermissionStoreQueryable = {
    async query(text, values) {
      calls.push({ text, values })
      const step = steps.shift()
      if (step === undefined) throw new Error('unexpected query')
      if ('error' in step) throw Object.assign(new Error('pg error'), step.error)
      return { rows: step.rows }
    },
  }
  return { db, calls }
}

const present = (contextTenant: string | null = tenantId): Step => ({
  rows: [{ context_tenant_id: contextTenant, store_present: true }],
})

describe('readEffectiveGrants', () => {
  it('returns sorted effective scopes and the epoch from one row', async () => {
    const { db, calls } = scripted(present(), { rows: [row()] })
    const result = await readEffectiveGrants(db, {
      tenantId,
      installationId,
      actorId: 'user-1',
    })
    expect(result).toEqual({
      tenant_id: tenantId,
      installation_id: installationId,
      installation_state: 'active',
      active_release_id: releaseId,
      permission_epoch: 7,
      granted_scopes: ['contacts.read', 'contacts.write'],
    })
    expect(calls[1]?.text).toContain('public.plugin_effective_grants($1::uuid, $2::text)')
    expect(calls[1]?.values).toEqual([installationId, 'user-1'])
  })

  it('returns null when the installation is not visible to the tenant', async () => {
    const { db } = scripted(present(), { rows: [] })
    await expect(readEffectiveGrants(db, { tenantId, installationId })).resolves.toBeNull()
  })

  it('fails closed with 503 when the M2 function is not installed', async () => {
    const { db, calls } = scripted({
      rows: [{ context_tenant_id: tenantId, store_present: false }],
    })
    await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
      code: PLUGIN_PERMISSION_STORE_UNAVAILABLE,
      statusCode: 503,
    })
    expect(calls).toHaveLength(1)
  })

  it.each(['42P01', '42883', '42703'])(
    'maps SQLSTATE %s from an absent schema to 503',
    async (code) => {
      const { db } = scripted(present(), { error: { code } })
      await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
        code: PLUGIN_PERMISSION_STORE_UNAVAILABLE,
        statusCode: 503,
      })
    }
  )

  it('rethrows unrelated database errors unchanged', async () => {
    const { db } = scripted(present(), { error: { code: '57014' } })
    await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
      code: '57014',
    })
  })

  it('refuses a connection whose tenant context differs from the request', async () => {
    const { db, calls } = scripted(present(otherTenantId))
    await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
      code: PLUGIN_PERMISSION_AUTHORITY_MISMATCH,
      statusCode: 403,
    })
    expect(calls).toHaveLength(1)
  })

  it('refuses a connection with no tenant context at all', async () => {
    const { db } = scripted(present(null))
    await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
      code: PLUGIN_PERMISSION_AUTHORITY_MISMATCH,
    })
  })

  it('refuses a row that names another tenant', async () => {
    const { db } = scripted(present(), { rows: [row({ tenant_id: otherTenantId })] })
    await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
      code: PLUGIN_PERMISSION_AUTHORITY_MISMATCH,
    })
  })

  it.each([
    ['a non-numeric epoch', { permission_epoch: 'seven' }],
    ['a zero epoch', { permission_epoch: '0' }],
    ['an unsafe epoch', { permission_epoch: '9007199254740993' }],
    ['a malformed scope', { granted_scopes: ['Contacts.Read'] }],
    ['duplicate scopes', { granted_scopes: ['contacts.read', 'contacts.read'] }],
    ['scopes on a disabled installation', { installation_state: 'disabled' }],
    ['a malformed release id', { active_release_id: 'release-1' }],
  ])('fails closed on %s', async (_label, overrides) => {
    const { db } = scripted(present(), { rows: [row(overrides)] })
    await expect(readEffectiveGrants(db, { tenantId, installationId })).rejects.toMatchObject({
      code: PLUGIN_PERMISSION_STORE_UNAVAILABLE,
    })
  })

  it('accepts an empty scope set on a disabled installation', async () => {
    const { db } = scripted(present(), {
      rows: [row({ installation_state: 'disabled', granted_scopes: [], active_release_id: null })],
    })
    await expect(readEffectiveGrants(db, { tenantId, installationId })).resolves.toMatchObject({
      installation_state: 'disabled',
      active_release_id: null,
      granted_scopes: [],
    })
  })

  it('validates identifiers before touching the database', async () => {
    const { db, calls } = scripted()
    await expect(
      readEffectiveGrants(db, { tenantId: 'tenant-a', installationId })
    ).rejects.toMatchObject({ code: PLUGIN_PERMISSION_AUTHORITY_MISMATCH })
    await expect(
      readEffectiveGrants(db, { tenantId, installationId, actorId: '' })
    ).rejects.toMatchObject({ code: PLUGIN_PERMISSION_AUTHORITY_MISMATCH })
    expect(calls).toHaveLength(0)
  })
})
