import { describe, expect, it } from 'vitest'
import { ProcessReconciliationService } from '../../services/ProcessReconciliationService'
import type { ProcessOverviewItem, ProcessSourceFreshness } from '../../processes/processTypes'

const baseItem: ProcessOverviewItem = {
  process_id: 'test',
  family: 'runtime.worker',
  label: 'Worker',
  scope: 'platform',
  tenant_id: null,
  tenant_name: null,
  account_id: null,
  account_label: null,
  provider: null,
  status: 'unknown',
  classification: 'required',
  source_statuses: {},
  counts: {},
  last_activity_at: null,
  oldest_pending_at: null,
  stale_reason: null,
  last_error_class: null,
  last_error_message_safe: null,
  owner: { layer: 'runtime', service: 'test', queues: [], dbLedgers: [] },
  visibility: { hiddenByDefault: false, apiSurfaces: [], uiSurfaces: [] },
  detail_links: {},
  recovery: {
    lane_id: null,
    dry_run_available: false,
    dry_run_actions: [],
    expired_lease_recovery: null,
    lease_table: null,
    lease_owner_field: null,
    lease_until_field: null,
    contract_notes: null,
  },
  future_actions: [],
}

const sourceFreshness: ProcessSourceFreshness = {
  generated_at: '2026-05-18T10:00:00.000Z',
  db: {
    ok: true,
    latest_heartbeat_tick_at: null,
    runtime_instances: 0,
    latest_worker_seen_at: null,
    latest_core_seen_at: '2026-05-18T10:00:00.000Z',
  },
  redis: { ok: true, queues_checked: 1 },
  registry: { entries: 1 },
}

describe('ProcessReconciliationService', () => {
  it('flags missing worker runtime and queue backlog', () => {
    const service = new ProcessReconciliationService()
    const findings = service.buildFindings(
      [
        { ...baseItem, family: 'runtime.worker', status: 'unknown' },
        {
          ...baseItem,
          process_id: 'queue:test',
          family: 'heartbeat.email_enrich',
          label: 'Email enrich',
          counts: { active: 2 },
        },
      ],
      sourceFreshness
    )

    expect(findings.map((finding) => finding.code)).toContain('worker_missing')
    expect(findings.map((finding) => finding.code)).toContain('bullmq_active_without_live_worker')
  })

  it('does not treat failed owned queues as a failed worker runtime when runtime heartbeat is running', () => {
    const service = new ProcessReconciliationService()
    const findings = service.buildFindings(
      [
        {
          ...baseItem,
          family: 'runtime.worker',
          status: 'failed',
          source_statuses: { queue: 'failed', runtime: 'running' },
          counts: { active: 2, failed: 8 },
        },
        {
          ...baseItem,
          process_id: 'queue:test',
          family: 'heartbeat.email_enrich',
          label: 'Email enrich',
          counts: { active: 2 },
        },
      ],
      {
        ...sourceFreshness,
        db: {
          ...sourceFreshness.db,
          runtime_instances: 1,
          latest_worker_seen_at: '2026-05-18T10:00:00.000Z',
        },
      }
    )

    expect(findings.map((finding) => finding.code)).not.toContain(
      'bullmq_active_without_live_worker'
    )
    expect(findings.map((finding) => finding.code)).not.toContain('worker_missing')
  })

  it('flags stale leases and stale heartbeat ticks', () => {
    const service = new ProcessReconciliationService()
    const findings = service.buildFindings(
      [
        { ...baseItem, family: 'runtime.worker', status: 'running' },
        { ...baseItem, process_id: 'heartbeat', family: 'heartbeat.tick', status: 'stale' },
        {
          ...baseItem,
          process_id: 'account:test',
          family: 'import.imap',
          label: 'IMAP import',
          status: 'stale',
          stale_reason: 'Integration account processing lease is expired',
        },
      ],
      {
        ...sourceFreshness,
        db: {
          ...sourceFreshness.db,
          runtime_instances: 1,
          latest_worker_seen_at: '2026-05-18T10:00:00.000Z',
        },
      }
    )

    expect(findings.map((finding) => finding.code)).toContain('heartbeat_stale')
    expect(findings.map((finding) => finding.code)).toContain('db_running_with_expired_lease')
  })
})
