import { describe, expect, it } from 'vitest'
import { accountSyncHealth } from './AccountSyncHealth'

const owner = '00000000-0000-4000-8000-000000000001'
const fixtureTenant = '81d0c5d3-0000-4000-8000-000000000001'
const now = new Date('2026-11-07T12:00:00Z')
const gate = { tenantAllowlist: new Set([owner]), defaultDenied: false, allowAllTenants: false }
const account = { tenant_id: owner, heartbeat_sync_enabled: true, enabled_products: { mail: true },
  next_sync_at: '2026-11-07T13:00:00Z', created_at: '2026-11-01T12:00:00Z' }

describe('effective mail synchronization health', () => {
  it('admits only enabled mail with an admitted tenant and a non-overdue schedule', () => {
    expect(accountSyncHealth(account, gate, now)).toEqual({ sync_health: 'ok',
      sync_health_reason: 'SCHEDULED', sync_health_since: null, effective_sync_enabled: true })
    expect(accountSyncHealth({ ...account, next_sync_at: now }, gate, now).sync_health).toBe('ok')
    // 61eff8dee6 (12.11.): overdue only beyond the grace of the cadence, and only with a known cadence.
    expect(accountSyncHealth({ ...account, next_sync_at: '2026-11-07T11:49:59Z', interval_seconds: 60 }, gate, now))
      .toEqual({ sync_health: 'overdue', sync_health_reason: 'SYNC_OVERDUE',
        sync_health_since: '2026-11-07T11:49:59.000Z', effective_sync_enabled: false })
  })
  it.each([
    [{ heartbeat_sync_enabled: false }, 'SYNC_DISABLED'],
    [{ enabled_products: { mail: false } }, 'MAIL_DISABLED'],
    [{ enabled_products: null }, 'MAIL_DISABLED'],
    [{ tenant_id: fixtureTenant }, 'TENANT_NOT_ADMITTED'],
    [{ next_sync_at: null }, 'NEXT_SYNC_MISSING'],
    [{ next_sync_at: 'invalid' }, 'NEXT_SYNC_MISSING'],
  ])('explains a non-scheduled account without modifying it: %s', (patch, reason) => {
    const row = { ...account, ...patch }
    const before = structuredClone(row)
    expect(accountSyncHealth(row, gate, now)).toEqual({ sync_health: 'not_scheduled',
      sync_health_reason: reason, sync_health_since: null, effective_sync_enabled: false })
    expect(row).toEqual(before)
  })
  it('dates a tenant exclusion from the overdue schedule, never from an unrelated update', () => {
    expect(accountSyncHealth({ ...account, tenant_id: fixtureTenant, next_sync_at: '2026-11-06T12:00:00Z' }, gate, now))
      .toMatchObject({ sync_health: 'not_scheduled', sync_health_reason: 'TENANT_NOT_ADMITTED',
        sync_health_since: '2026-11-06T12:00:00.000Z', effective_sync_enabled: false })
  })
  it('matches discovery allowlist semantics, including default deny and explicit unrestricted admission', () => {
    expect(accountSyncHealth(account, { ...gate, tenantAllowlist: new Set(), defaultDenied: true }, now).sync_health_reason)
      .toBe('TENANT_NOT_ADMITTED')
    expect(accountSyncHealth({ ...account, tenant_id: fixtureTenant },
      { ...gate, tenantAllowlist: new Set(), allowAllTenants: true }, now).sync_health).toBe('ok')
    // A nonempty allowlist still restricts discovery even with allow-all set.
    expect(accountSyncHealth({ ...account, tenant_id: fixtureTenant }, { ...gate, allowAllTenants: true }, now).sync_health_reason)
      .toBe('TENANT_NOT_ADMITTED')
  })
})


describe('IMAP switch matches connector discovery', () => {
  const imap = { ...account, provider: 'imap', status: 'active',
    enabled_products: { mail: false, calendar: false, contacts: false } }
  it('shows an enabled legacy IMAP account ON without changing product settings', () => {
    const before = structuredClone(imap)
    expect(accountSyncHealth(imap, gate, now)).toMatchObject({
      effective_sync_enabled: true, sync_health: 'ok', sync_health_reason: 'SCHEDULED',
    })
    expect(imap).toEqual(before)
    expect(accountSyncHealth({ ...imap, heartbeat_sync_enabled: false }, gate, now))
      .toMatchObject({ effective_sync_enabled: false, sync_health_reason: 'SYNC_DISABLED' })
  })
  it('keeps a due account ON while honestly reporting overdue health', () => {
    expect(accountSyncHealth({ ...imap, next_sync_at: '2026-11-07T11:49:59Z', interval_seconds: 60 }, gate, now))
      .toMatchObject({ effective_sync_enabled: true, sync_health: 'overdue', sync_health_reason: 'SYNC_OVERDUE' })
  })
  it('uses the scheduler retry schedule and retains tenant/missing-schedule exclusions', () => {
    expect(accountSyncHealth({ ...imap, next_sync_at: '2026-11-07T11:59:59Z',
      next_retry_at: '2026-11-07T13:00:00Z' }, gate, now))
      .toMatchObject({ effective_sync_enabled: true, sync_health: 'ok' })
    expect(accountSyncHealth({ ...imap, tenant_id: fixtureTenant }, gate, now))
      .toMatchObject({ effective_sync_enabled: false, sync_health_reason: 'TENANT_NOT_ADMITTED' })
    expect(accountSyncHealth({ ...imap, next_sync_at: null }, gate, now))
      .toMatchObject({ effective_sync_enabled: false, sync_health_reason: 'NEXT_SYNC_MISSING' })
  })
})
