import { describe, expect, it, vi } from 'vitest'
import { ContactAutoCreationSettingsService, contactAutoCreationMutationSchema } from './ContactAutoCreationSettingsService'
import { autoContactCreationEnabled } from '../services/contacts/auto-create/AutoContactCreationSetting'

describe('tenant contact creation setting', () => {
  it.each([null, undefined, true, { enabled: true }])('defaults on and preserves compatible enabled value %j', value => {
    expect(autoContactCreationEnabled(value)).toBe(true)
  })
  it.each([false, { enabled: false }])('respects explicit OFF %j', value => {
    expect(autoContactCreationEnabled(value)).toBe(false)
  })
  it.each(['false', {}, { enabled: 'false' }, 0])('refuses malformed persisted configuration %j', value => {
    expect(() => autoContactCreationEnabled(value)).toThrow('CONTACT_AUTO_CREATION_SETTING_INVALID')
  })
  it('admits only an explicit boolean with a CAS revision and no client tenant/actor', () => {
    expect(contactAutoCreationMutationSchema.safeParse({ enabled: false, expectedRevision: null }).success).toBe(true)
    for (const body of [{ enabled: 'false', expectedRevision: null }, { enabled: false },
      { enabled: false, expectedRevision: null, tenantId: 'another tenant' }])
      expect(contactAutoCreationMutationSchema.safeParse(body).success).toBe(false)
  })
  it('uses the canonical audited tenant mutator, missing-row CAS zero and idempotency', async () => {
    const resolve = vi.fn(async () => ({ value: { enabled: false }, revision: 1, editable: true, source: 'tenant_override' }))
    const upsertSetting = vi.fn(async () => ({ enabled: false }))
    const service = new ContactAutoCreationSettingsService({ resolve } as any, { upsertSetting } as any)
    expect(await service.update({ tenantId: 'tenant', actorId: 'owner', requestId: 'request',
      idempotencyKey: 'key', mutation: { enabled: false, expectedRevision: null } }))
      .toEqual({ enabled: false, revision: 1, editable: true, source: 'tenant_override' })
    expect(upsertSetting).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant', actorId: 'owner',
      key: 'contacts.auto_create_enabled', value: { enabled: false }, expectedRevision: 0,
      idempotencyKey: 'key', actorKind: 'user' }))
    upsertSetting.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'STALE_SETTING_REVISION' }))
    await expect(service.update({ tenantId: 'tenant', actorId: 'owner', requestId: 'request',
      idempotencyKey: 'other', mutation: { enabled: true, expectedRevision: 1 } })).rejects.toMatchObject({ code: 'STALE_SETTING_REVISION' })
  })
})
