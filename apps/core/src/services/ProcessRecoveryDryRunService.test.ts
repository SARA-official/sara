import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProcessRecoveryDryRunService } from './ProcessRecoveryDryRunService'

const tenantId = '11111111-1111-4111-8111-111111111111'

const summaryRow = {
  total_processing_count: '3',
  stale_processing_count: '2',
  missing_lease_count: '1',
  expired_lease_count: '1',
  oldest_stale_at: '2026-07-05T09:00:00.000Z',
}

const staleRow = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  tenant_id: tenantId,
  status_value: 'processing',
  lease_owner: 'worker-1',
  lease_until: '2026-07-05T09:00:00.000Z',
  updated_at: '2026-07-05T09:05:00.000Z',
  last_error_safe: { code: 'worker_lost' },
}

function buildService() {
  const service = new ProcessRecoveryDryRunService({} as any)
  const internals = service as any
  const readSummary = vi
    .spyOn(internals, 'readStaleEmailLaneSummary')
    .mockResolvedValue([summaryRow])
  const readSamples = vi.spyOn(internals, 'readStaleEmailLaneSamples').mockResolvedValue([staleRow])
  const applyRecovery = vi.spyOn(internals, 'applyStaleEmailLaneRecovery').mockResolvedValue([
    {
      ...staleRow,
      recovered_status: 'pending',
    },
  ])

  return { service, readSummary, readSamples, applyRecovery }
}

describe('ProcessRecoveryDryRunService stale email lease recovery', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('requires tenant_id or allowAllTenants=true before reading rows', async () => {
    const { service, readSummary, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.spam_scan',
    })

    expect(result).toMatchObject({
      dry_run: true,
      applied: false,
      would_mutate: false,
      target: {
        tenant_id: null,
        allow_all_tenants: false,
        tenant_scope: 'rejected_unbounded',
      },
    })
    expect(result.warnings).toContain(
      'tenant_id is required unless allowAllTenants=true; no recovery query was run.'
    )
    expect(readSummary).not.toHaveBeenCalled()
    expect(readSamples).not.toHaveBeenCalled()
    expect(applyRecovery).not.toHaveBeenCalled()
  })

  it('defaults to dry-run and reports the rows it would recover', async () => {
    const { service, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.spam_scan',
      tenantId,
      limit: 500,
    })

    expect(result).toMatchObject({
      action: 'recover_stale_email_processing_leases',
      dry_run: true,
      applied: false,
      would_mutate: true,
      approval_required: true,
      target: {
        lane_id: 'email.spam_scan',
        tenant_id: tenantId,
        allow_all_tenants: false,
        tenant_scope: 'single_tenant',
        limit: 100,
        stale_after_minutes: 15,
      },
      evidence: {
        lane_id: 'email.spam_scan',
        status_field: 'spam_state',
        reset_status: 'pending',
        stale_processing_count: 2,
        recovered_count: 0,
      },
    })
    expect(readSamples).toHaveBeenCalledWith(
      expect.objectContaining({ laneId: 'email.spam_scan' }),
      tenantId,
      100,
      expect.any(Object),
      15
    )
    expect(applyRecovery).not.toHaveBeenCalled()
    expect(result.warnings).toContain(
      'Default dry-run safety is active; no email_message rows were changed.'
    )
  })

  it('requires force=true before leaving dry-run mode', async () => {
    const { service, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.gate',
      tenantId,
      dryRun: false,
    })

    expect(result.dry_run).toBe(true)
    expect(result.applied).toBe(false)
    expect(result.would_mutate).toBe(true)
    expect(result.warnings).toContain(
      'Apply was requested without force=true; returned a dry-run instead.'
    )
    expect(applyRecovery).not.toHaveBeenCalled()
  })

  it('requires tenant_id or allowAllTenants=true for apply mode', async () => {
    const { service, readSummary, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'feed.materialize',
      dryRun: false,
      force: true,
    })

    expect(result.dry_run).toBe(true)
    expect(result.applied).toBe(false)
    expect(result.would_mutate).toBe(false)
    expect(result.target.tenant_id).toBeNull()
    expect(result.warnings).toContain(
      'tenant_id is required unless allowAllTenants=true; no recovery query was run.'
    )
    expect(readSummary).not.toHaveBeenCalled()
    expect(readSamples).not.toHaveBeenCalled()
    expect(applyRecovery).not.toHaveBeenCalled()
  })

  it('rejects invalid tenant ids before reading or applying', async () => {
    const { service, readSummary, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.spam_scan',
      tenantId: 'not-a-uuid',
      dryRun: false,
      force: true,
    })

    expect(result.dry_run).toBe(true)
    expect(result.applied).toBe(false)
    expect(result.warnings).toContain('tenant_id must be a valid UUID when provided.')
    expect(readSummary).not.toHaveBeenCalled()
    expect(readSamples).not.toHaveBeenCalled()
    expect(applyRecovery).not.toHaveBeenCalled()
  })

  it('allows explicit all-tenant dry-runs without applying', async () => {
    const { service, readSummary, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.spam_scan',
      allowAllTenants: true,
      limit: 2,
    })

    expect(result).toMatchObject({
      dry_run: true,
      applied: false,
      would_mutate: true,
      target: {
        tenant_id: null,
        allow_all_tenants: true,
        tenant_scope: 'all_tenants',
        limit: 2,
      },
    })
    expect(readSummary).toHaveBeenCalledWith(
      expect.objectContaining({ laneId: 'email.spam_scan' }),
      null,
      expect.any(Object),
      15
    )
    expect(readSamples).toHaveBeenCalledWith(
      expect.objectContaining({ laneId: 'email.spam_scan' }),
      null,
      2,
      expect.any(Object),
      15
    )
    expect(applyRecovery).not.toHaveBeenCalled()
  })

  it('applies recovery only with dryRun=false, force=true, tenantId, and a supported lane', async () => {
    const { service, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.enrich',
      tenantId,
      limit: 2,
      dryRun: false,
      force: true,
      staleAfterMinutes: 30,
    })

    expect(result).toMatchObject({
      dry_run: false,
      applied: true,
      would_mutate: false,
      approval_required: false,
      target: {
        lane_id: 'email.enrich',
        tenant_id: tenantId,
        allow_all_tenants: false,
        tenant_scope: 'single_tenant',
        limit: 2,
        stale_after_minutes: 30,
      },
      evidence: {
        lane_id: 'email.enrich',
        status_field: 'ai_processing_state',
        recovered_count: 1,
      },
    })
    expect((result.evidence.sample as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: staleRow.id,
      recovered_status: 'pending',
      lease_owner: 'worker-1',
    })
    expect(readSamples).not.toHaveBeenCalled()
    expect(applyRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ laneId: 'email.enrich' }),
      tenantId,
      2,
      expect.any(Object),
      30
    )
  })

  it('applies all-tenant recovery only when that scope is explicit', async () => {
    const { service, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'email.gate',
      allowAllTenants: true,
      limit: 3,
      dryRun: false,
      force: true,
    })

    expect(result).toMatchObject({
      dry_run: false,
      applied: true,
      approval_required: false,
      target: {
        lane_id: 'email.gate',
        tenant_id: null,
        allow_all_tenants: true,
        tenant_scope: 'all_tenants',
        limit: 3,
      },
    })
    expect(readSamples).not.toHaveBeenCalled()
    expect(applyRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ laneId: 'email.gate' }),
      null,
      3,
      expect.any(Object),
      15
    )
  })

  it('rejects unsupported lanes before reading or applying', async () => {
    const { service, readSummary, readSamples, applyRecovery } = buildService()

    const result = await service.recoverStaleEmailProcessingLeases({
      laneId: 'asset.extract',
      tenantId,
      dryRun: false,
      force: true,
    })

    expect(result.dry_run).toBe(true)
    expect(result.applied).toBe(false)
    expect(result.warnings).toContain(
      'No email_message stale lease recovery is configured for this lane.'
    )
    expect(readSummary).not.toHaveBeenCalled()
    expect(readSamples).not.toHaveBeenCalled()
    expect(applyRecovery).not.toHaveBeenCalled()
  })
})
