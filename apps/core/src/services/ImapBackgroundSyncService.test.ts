import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Job } from 'bullmq'
import type { ProviderSyncRequest } from './IntegrationSyncService'
import { executeImapBackgroundSync, type ImapBackgroundSyncJob } from './ImapBackgroundSyncService'

const mocks = vi.hoisted(() => ({
  runProviderSync: vi.fn(),
  selectFrom: vi.fn(),
  select: vi.fn(),
  where: vi.fn(),
  executeTakeFirst: vi.fn(),
}))
vi.mock('../config/database', () => ({ getDatabase: () => mocks }))
vi.mock('../queues', () => ({ getHeartbeatConnectorQueue: vi.fn() }))
vi.mock('../heartbeat/jobOptions', () => ({ heartbeatJobOptions: vi.fn() }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('./IntegrationSyncService', () => ({ integrationSyncService: { runProviderSync: mocks.runProviderSync } }))
vi.mock('./NotificationService', () => ({ notificationService: {} }))

function job(): Job<ImapBackgroundSyncJob> {
  return { id: 'manual-job', data: {
    tenant_id: 'tenant-a', user_id: 'owner-a', item_id: 'account-a',
    manual_imap_import: { request: {
      background_job_id: 'manual-job', selected_account_id: 'account-a',
      account_scope: 'selected', products: ['email'], dry_run: false, origin: 'acceptance',
    } as ProviderSyncRequest },
  } } as Job<ImapBackgroundSyncJob>
}

describe('manual IMAP queue ownership handoff', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.selectFrom.mockReturnValue(mocks)
    mocks.select.mockReturnValue(mocks)
    mocks.where.mockReturnValue(mocks)
    mocks.executeTakeFirst.mockResolvedValue({ id: 'account-a' })
  })

  it('completes a typed lock handoff without claiming the import finished', async () => {
    mocks.runProviderSync.mockRejectedValue(Object.assign(new Error('Already running'), {
      code: 'IMAP_IMPORT_ALREADY_RUNNING',
    }))
    await expect(executeImapBackgroundSync(job())).resolves.toMatchObject({
      success: true, messages_processed: 0, sync_status: 'partial',
      continuation_required: true, deferred_reason: 'IMAP_IMPORT_ALREADY_RUNNING',
    })
    expect(mocks.runProviderSync).toHaveBeenCalledTimes(1)
    expect(mocks.runProviderSync).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-a', userId: 'owner-a', connectedAccountId: 'account-a', trigger: 'manual',
      request: expect.objectContaining({ background_job_id: 'manual-job', origin: 'acceptance' }),
    }))
  })

  it('keeps a partial import with progress and a real connection error failed', async () => {
    mocks.runProviderSync.mockResolvedValue({ success: false,
      results: { email: { synced_count: 374 } }, errors: ['Connection not available'] })
    await expect(executeImapBackgroundSync(job())).rejects.toThrow('Connection not available')
  })

  it.each(['Connection not available', 'IMAP_IMPORT_ALREADY_RUNNING'])('preserves untyped failure: %s', async (message) => {
    const error = new Error(message)
    mocks.runProviderSync.mockRejectedValue(error)
    await expect(executeImapBackgroundSync(job())).rejects.toBe(error)
  })

  it('keeps ordinary successful import counts', async () => {
    mocks.runProviderSync.mockResolvedValue({ success: true, results: { email: { synced_count: 12 } } })
    const result = await executeImapBackgroundSync(job())
    expect(result).toMatchObject({ success: true, messages_processed: 12 })
    expect(result.continuation_required).toBeUndefined()
  })

  it('rejects an unavailable account before calling the provider with tenant/owner fences intact', async () => {
    mocks.executeTakeFirst.mockResolvedValue(undefined)
    await expect(executeImapBackgroundSync(job())).rejects.toThrow('no longer available to its owner')
    for (const clause of [
      ['id', '=', 'account-a'], ['tenant_id', '=', 'tenant-a'], ['user_id', '=', 'owner-a'],
      ['provider', '=', 'imap'], ['status', '=', 'active'], ['deleted_at', 'is', null],
    ]) expect(mocks.where).toHaveBeenCalledWith(...clause)
    expect(mocks.runProviderSync).not.toHaveBeenCalled()
  })

  it.each(['background_job_id', 'selected_account_id'] as const)('rejects a mismatched durable %s', async (key) => {
    const input = job()
    input.data.manual_imap_import.request[key] = 'another-scope'
    await expect(executeImapBackgroundSync(input)).rejects.toThrow('Invalid durable IMAP import scope')
    expect(mocks.runProviderSync).not.toHaveBeenCalled()
  })
})
