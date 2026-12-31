import { describe, expect, it, vi } from 'vitest'
import { runToolBrokerResultRetentionHeartbeatStep } from '../../heartbeat/tickJob'

const emptySweep = {
  status: 'success' as const,
  candidateTenantCount: 0,
  processedTenantCount: 0,
  inspectedVersionCount: 0,
  removedVersionCount: 0,
  failedVersionCount: 0,
  failedTenantCount: 0,
  tenantLimitReached: false,
  discoveryLimitReached: false,
  scanFailed: false,
  probedTenantCount: 0,
  agedLateCleanupTombstoneCount: 0,
  nextTenantCursor: null,
}

describe('Heartbeat Tool Broker result retention step', () => {
  it('stays disabled under an allowlist that excludes the lane', async () => {
    const log = vi.fn()
    const runSweep = vi.fn()

    await expect(
      runToolBrokerResultRetentionHeartbeatStep({
        job: { log },
        tickNumber: 51,
        enabled: false,
        runSweep,
      })
    ).resolves.toEqual({
      lane: 'tool_broker.result_retention',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    })
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('reports a clean bounded no-op with stable aggregate logging', async () => {
    const log = vi.fn()

    await expect(
      runToolBrokerResultRetentionHeartbeatStep({
        job: { log },
        tickNumber: 52,
        enabled: true,
        loadCursor: vi.fn(async () => null),
        runSweep: vi.fn(async () => emptySweep),
      })
    ).resolves.toEqual({
      lane: 'tool_broker.result_retention',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'ran',
      cursor: null,
      aged_late_cleanup_tombstone_count: 0,
      aged_late_cleanup_tombstone_count_scope: 'probed_tenants',
    })
    expect(log).toHaveBeenCalledWith(
      '[Heartbeat Tick 52] tool_broker.result_retention: probed_tenants=0 candidate_tenants=0 processed_tenants=0 inspected_versions=0 removed_versions=0 failed_versions=0 failed_tenants=0 aged_late_cleanup_tombstones_in_probed_tenants=0 tenant_limit_reached=false discovery_limit_reached=false scan_failed=false'
    )
  })

  it('maps bounded partial cleanup counts without exposing tenant identifiers', async () => {
    const log = vi.fn()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const result = await runToolBrokerResultRetentionHeartbeatStep({
      job: { log },
      tickNumber: 53,
      enabled: true,
      loadCursor: vi.fn(async () => 'tenant-0024'),
      runSweep: vi.fn(async () => ({
        status: 'partial_failure' as const,
        candidateTenantCount: 12,
        processedTenantCount: 9,
        inspectedVersionCount: 25,
        removedVersionCount: 21,
        failedVersionCount: 2,
        failedTenantCount: 1,
        tenantLimitReached: true,
        discoveryLimitReached: true,
        scanFailed: false,
        probedTenantCount: 25,
        agedLateCleanupTombstoneCount: 4,
        nextTenantCursor: 'tenant-0049',
      })),
    })

    expect(result).toEqual({
      lane: 'tool_broker.result_retention',
      discovered: 12,
      claimed: 9,
      enqueued: 21,
      errors: 3,
      status: 'ran',
      cursor: 'tenant-0049',
      aged_late_cleanup_tombstone_count: 4,
      aged_late_cleanup_tombstone_count_scope: 'probed_tenants',
    })
    expect(String(log.mock.calls[0]?.[0])).toContain('tenant_limit_reached=true')
    expect(String(log.mock.calls[0]?.[0])).toContain('discovery_limit_reached=true')
    expect(String(log.mock.calls[0]?.[0])).toContain('probed_tenants=25')
    expect(String(log.mock.calls[0]?.[0])).toContain(
      'aged_late_cleanup_tombstones_in_probed_tenants=4'
    )
    expect(JSON.stringify(log.mock.calls)).not.toContain(tenantId)
  })

  it('collapses unexpected errors to a content-free stable code', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const log = vi.fn()

    const result = await runToolBrokerResultRetentionHeartbeatStep({
      job: { log },
      tickNumber: 54,
      enabled: true,
      loadCursor: vi.fn(async () => 'tenant-0049'),
      runSweep: vi.fn(async () => {
        throw new Error(`retention failed for ${tenantId}`)
      }),
    })

    expect(result).toMatchObject({
      lane: 'tool_broker.result_retention',
      status: 'failed',
      errors: 1,
      error: 'tool_broker_result_retention_failed',
      cursor: 'tenant-0049',
    })
    expect(JSON.stringify(result)).not.toContain(tenantId)
    expect(JSON.stringify(log.mock.calls)).not.toContain(tenantId)
  })

  it('passes the durable cursor into the sweep and persists its continuation', async () => {
    const runSweep = vi.fn(async () => ({
      ...emptySweep,
      probedTenantCount: 25,
      nextTenantCursor: 'tenant-0049',
    }))

    await expect(
      runToolBrokerResultRetentionHeartbeatStep({
        job: { log: vi.fn() },
        tickNumber: 55,
        enabled: true,
        loadCursor: vi.fn(async () => 'tenant-0024'),
        runSweep,
      })
    ).resolves.toMatchObject({ status: 'ran', cursor: 'tenant-0049' })
    expect(runSweep).toHaveBeenCalledWith('tenant-0024')
  })

  it('fails closed for corrupt durable state and writes a clean restart cursor', async () => {
    const runSweep = vi.fn()

    await expect(
      runToolBrokerResultRetentionHeartbeatStep({
        job: { log: vi.fn() },
        tickNumber: 56,
        enabled: true,
        loadCursor: vi.fn(async () => {
          throw new Error('Heartbeat lane cursor is malformed')
        }),
        runSweep,
      })
    ).resolves.toMatchObject({
      status: 'failed',
      errors: 1,
      cursor: null,
      error: 'tool_broker_result_retention_failed',
    })
    expect(runSweep).not.toHaveBeenCalled()
  })
})
