import { describe, expect, it } from 'vitest'
import {
  buildImportProductStatus,
  isRuntimeWorkerFresh,
  normalizeImportRunLifecycleStatus,
} from '../../services/ImportProductStatusService'

describe('ImportProductStatusService', () => {
  it('reports active imports as importing', () => {
    const status = buildImportProductStatus({
      status: 'running',
      product: 'mail',
      accountName: 'user@example.com',
    })

    expect(status.product_status).toBe('importing')
    expect(status.product_status_label).toBe('Importing')
    expect(status.next_action).toBeNull()
  })

  it('marks partial imports as continuable when the run can resume', () => {
    const status = buildImportProductStatus({
      status: 'partial',
      canContinue: true,
      product: 'mail',
      accountName: 'user@example.com',
    })

    expect(status.product_status).toBe('partial_needs_continuation')
    expect(status.next_action).toBe('continue_import')
  })

  it('marks failed non-resumable imports as needing support', () => {
    const status = buildImportProductStatus({
      status: 'failed',
      canContinue: false,
      product: 'contacts',
      accountName: 'user@example.com',
    })

    expect(status.product_status).toBe('support_required')
    expect(status.next_action).toBe('review_diagnostics')
  })

  it('distinguishes downstream processing from delayed worker processing', () => {
    const processing = buildImportProductStatus({
      status: 'success',
      product: 'mail',
      accountName: 'user@example.com',
      downstreamPending: 3,
      downstreamRunning: 2,
      workerFresh: true,
    })
    const delayed = buildImportProductStatus({
      status: 'success',
      product: 'mail',
      accountName: 'user@example.com',
      downstreamPending: 3,
      workerFresh: false,
    })

    expect(processing.product_status).toBe('processing')
    expect(processing.downstream_pending).toBe(3)
    expect(processing.downstream_running).toBe(2)
    expect(delayed.product_status).toBe('delayed')
    expect(delayed.next_action).toBe('wait_or_contact_support')
  })

  it('derives downstream totals from phase summaries', () => {
    const status = buildImportProductStatus({
      status: 'success',
      product: 'mail',
      accountName: 'user@example.com',
      workerFresh: true,
      phaseSummaries: [
        {
          key: 'gate',
          label: 'Mail gate',
          status: 'waiting',
          total: 10,
          completed: 7,
          pending: 3,
          running: 0,
          failed: 0,
          stale: 0,
        },
        {
          key: 'attachments',
          label: 'Attachment ingest',
          status: 'processing',
          total: 4,
          completed: 2,
          pending: 0,
          running: 2,
          failed: 0,
          stale: 0,
        },
      ],
    })

    expect(status.product_status).toBe('processing')
    expect(status.downstream_pending).toBe(3)
    expect(status.downstream_running).toBe(2)
    expect(status.phase_summaries).toHaveLength(2)
  })

  it('marks stale downstream phase work as stuck before generic failures', () => {
    const status = buildImportProductStatus({
      status: 'success',
      product: 'mail',
      accountName: 'user@example.com',
      workerFresh: true,
      phaseSummaries: [
        {
          key: 'feed',
          label: 'Feed preparation',
          status: 'stuck',
          total: 5,
          completed: 3,
          pending: 0,
          running: 1,
          failed: 1,
          stale: 1,
        },
      ],
    })

    expect(status.product_status).toBe('stuck')
    expect(status.downstream_stale).toBe(1)
    expect(status.next_action).toBe('review_diagnostics')
  })

  it('surfaces downstream failures before reporting complete', () => {
    const status = buildImportProductStatus({
      status: 'success',
      product: 'mail',
      accountName: 'user@example.com',
      downstreamFailed: 1,
      workerFresh: true,
    })

    expect(status.product_status).toBe('support_required')
    expect(status.downstream_failed).toBe(1)
  })

  it('reports complete only after import and downstream work are clear', () => {
    const status = buildImportProductStatus({
      status: 'success',
      product: 'mail',
      accountName: 'user@example.com',
    })

    expect(status.product_status).toBe('complete')
    expect(status.downstream_pending).toBe(0)
    expect(status.downstream_running).toBe(0)
    expect(status.downstream_failed).toBe(0)
  })

  it('normalizes durable run lifecycle status from sync_run fields', () => {
    expect(normalizeImportRunLifecycleStatus(null, null)).toBe('running')
    expect(normalizeImportRunLifecycleStatus('running', null)).toBe('running')
    expect(normalizeImportRunLifecycleStatus('success', '2026-05-18T10:00:00Z')).toBe('success')
    expect(normalizeImportRunLifecycleStatus('partial', '2026-05-18T10:00:00Z')).toBe('partial')
    expect(normalizeImportRunLifecycleStatus('error', '2026-05-18T10:00:00Z')).toBe('failed')
  })

  it('checks worker heartbeat freshness using a bounded freshness window', () => {
    const now = Date.parse('2026-05-18T10:02:00.000Z')

    expect(
      isRuntimeWorkerFresh({ status: 'running', last_seen_at: '2026-05-18T10:01:00.000Z' }, now)
    ).toBe(true)
    expect(
      isRuntimeWorkerFresh({ status: 'running', last_seen_at: '2026-05-18T10:00:00.000Z' }, now)
    ).toBe(false)
    expect(
      isRuntimeWorkerFresh({ status: 'stopped', last_seen_at: '2026-05-18T10:02:00Z' }, now)
    ).toBe(false)
    expect(isRuntimeWorkerFresh(null, now)).toBe(false)
  })
})
