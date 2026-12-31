import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatDiscoveryCandidate } from '../services/atomic-units/ChatAtomicUnitSourceDiscoveryAdapter'
import { main, reenqueueChatSources } from './atomic-units-reenqueue-chat-sources'

const NOW = new Date('2026-09-09T12:00:00Z')
const TENANT = '11111111-1111-4111-8111-111111111111'
const BOUNDARY = {
  kind: 'processing_state' as const,
  source: 'ChatAtomicUnitSourceDiscoveryAdapter',
}

function candidate(index: number): ChatDiscoveryCandidate {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  return {
    tenantId: TENANT,
    sourceId: id,
    cursorAt: NOW,
    row: {
      tenant_id: TENANT,
      thread_id: id,
      turn_id: id,
      run_id: id,
      session_id: id,
      user_message_id: id,
      final_message_id: id,
      requested_by_user_id: id,
      completed_at: NOW,
    },
  }
}

function adapter(count: number) {
  const rows = Array.from({ length: count }, (_, index) => candidate(index + 1))
  return {
    historyBoundary: BOUNDARY,
    readCandidates: vi.fn(async (input: { cursorSourceId: string | null; limit: number }) =>
      rows
        .filter((row) => input.cursorSourceId === null || row.sourceId > input.cursorSourceId)
        .slice(0, input.limit)
    ),
    dispatch: vi.fn().mockResolvedValue({ status: 'queued', idempotent: false }),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('canonical Chat re-enqueue consumer', () => {
  it('imports inertly and prints help without loading database or environment setup', async () => {
    vi.resetModules()
    const loadDatabase = vi.fn(() => {
      throw new Error('Database must not load for import/help')
    })
    const loadDotenv = vi.fn(() => {
      throw new Error('Environment must not load for import/help')
    })
    vi.doMock('../config/database', loadDatabase)
    vi.doMock('dotenv', loadDotenv)
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const imported = await import('./atomic-units-reenqueue-chat-sources')
    expect(write).not.toHaveBeenCalled()
    await imported.main(['--help'])
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining('manual entry retains its existing no-age selection')
    )
    expect(loadDatabase).not.toHaveBeenCalled()
    expect(loadDotenv).not.toHaveBeenCalled()
    vi.doUnmock('../config/database')
    vi.doUnmock('dotenv')
  })

  it('rejects invalid tenant authority input before any database setup', async () => {
    await expect(main(['--tenant', 'wrong'])).rejects.toThrow('--tenant must be a tenant UUID.')
  })

  it('consumes multiple canonical pages with the existing manual no-age input and reports automatic processing state', async () => {
    const source = adapter(205)
    const result = await reenqueueChatSources({
      tenantId: TENANT,
      live: false,
      limit: 500,
      adapter: source,
      now: NOW,
    })
    expect(source.readCandidates).toHaveBeenCalledTimes(3)
    expect(source.readCandidates.mock.calls.map(([input]) => input.limit)).toEqual([101, 101, 101])
    expect(source.readCandidates).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        tenantId: TENANT,
        scanFloorAt: null,
        cursorAt: null,
        cursorSourceId: null,
      })
    )
    expect(source.readCandidates).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursorSourceId: candidate(100).sourceId })
    )
    expect(source.dispatch).not.toHaveBeenCalled()
    expect(result.counts.candidates).toBe(205)
    expect(result.automatic_backfill_boundary).toEqual(BOUNDARY)
    expect(result.selection_boundary).toEqual({
      kind: 'no_age_predicate',
      source: 'atomic-units-reenqueue-chat-sources.existing_no_age_filter',
      basis_status: 'existing_behavior',
    })
    expect(result.selection.scan_floor_at).toBeNull()
    expect(result.selection).toMatchObject({
      pages_read: 3,
      has_more: false,
      stopped_because: 'selection_drained',
      full_history_complete: false,
      ingestion_complete: false,
      snapshot_consistency: 'not_certified',
    })
  })

  it('dispatches each selected canonical candidate once across pages', async () => {
    const source = adapter(103)
    const result = await reenqueueChatSources({
      tenantId: TENANT,
      live: true,
      limit: 500,
      adapter: source,
      now: NOW,
    })
    expect(source.dispatch).toHaveBeenCalledTimes(103)
    expect(new Set(source.dispatch.mock.calls.map(([row]) => row.sourceId)).size).toBe(103)
    expect(result.counts).toMatchObject({ candidates: 103, queued: 103, failed: 0 })
    expect(result.selection.ingestion_complete).toBe(false)
  })

  it('identifies an omitted next source at the unchanged invocation limit', async () => {
    const source = adapter(205)
    const result = await reenqueueChatSources({
      tenantId: TENANT,
      live: true,
      limit: 102,
      adapter: source,
      now: NOW,
    })
    expect(source.dispatch).toHaveBeenCalledTimes(102)
    expect(source.readCandidates.mock.calls.map(([input]) => input.limit)).toEqual([101, 3])
    expect(result.selection).toMatchObject({
      has_more: true,
      first_unprocessed_source_id: candidate(103).sourceId,
      remaining_source_count: null,
      stopped_because: 'invocation_limit',
    })
    expect(result.selection.continuation).toContain('fresh selection, not a snapshot resume')
  })

  it('does not advance past an admission failure or call it completed', async () => {
    const source = adapter(205)
    source.dispatch
      .mockResolvedValueOnce({ status: 'queued', idempotent: true })
      .mockResolvedValueOnce({
        status: 'failed',
        idempotent: false,
        reason: 'source_not_registered',
      })
    const result = await reenqueueChatSources({
      tenantId: TENANT,
      live: true,
      limit: 500,
      adapter: source,
      now: NOW,
    })
    expect(source.dispatch).toHaveBeenCalledTimes(2)
    expect(source.readCandidates).toHaveBeenCalledTimes(1)
    expect(result.counts).toMatchObject({ already_queued: 1, failed: 1 })
    expect(result.reasons).toEqual({ source_not_registered: 1 })
    expect(result.selection).toMatchObject({
      stopped_because: 'admission_failed',
      has_more: true,
      first_unprocessed_source_id: candidate(2).sourceId,
      full_history_complete: false,
    })
  })

  it('reports a failed second selection as unknown remainder rather than no sources', async () => {
    const source = adapter(205)
    source.readCandidates
      .mockImplementationOnce(async () => Array.from({ length: 101 }, (_, i) => candidate(i + 1)))
      .mockRejectedValueOnce(new Error('secret database detail'))
    const result = await reenqueueChatSources({
      tenantId: TENANT,
      live: false,
      limit: 500,
      adapter: source,
      now: NOW,
    })
    expect(result.counts.candidates).toBe(100)
    expect(result.selection).toMatchObject({
      stopped_because: 'selection_failed',
      has_more: null,
      remaining_source_count: null,
      full_history_complete: false,
    })
    expect(JSON.stringify(result)).not.toContain('secret database detail')
  })

  it('keeps policy-skipped sources visible instead of reporting ingestion completion', async () => {
    const source = adapter(1)
    source.dispatch.mockResolvedValue({
      status: 'skipped',
      idempotent: false,
      reason: 'source_no_ai_usage',
    })
    const result = await reenqueueChatSources({
      tenantId: TENANT,
      live: true,
      limit: 500,
      adapter: source,
      now: NOW,
    })
    expect(result.counts.skipped).toBe(1)
    expect(result.reasons).toEqual({ source_no_ai_usage: 1 })
    expect(result.selection.ingestion_complete).toBe(false)
  })
})
