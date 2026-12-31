import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { observeDiscoveryProgress } from './discoveryMonitoring'
import type { AtomicUnitSourceDiscoveryAdapter } from '../services/atomic-units/AtomicUnitSourceDiscoveryAdapter'

vi.mock('../services/atomic-units/AtomicUnitSourceDiscoveryService', () => ({
  createDefaultAtomicUnitSourceDiscoveryAdapters: () => [],
}))
vi.mock('../services/atomic-units/EmailSemanticSourceProductionFactory', () => ({
  createEmailSemanticSourceProductionAdapters: () => [],
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const start = new Date('2026-10-22T12:00:00Z')
const checkpoint = {
  source_family: 'email_message',
  control_state: 'active',
  cursor_completed_at: new Date('2026-10-19T17:11:00Z'),
  cursor_source_id: 'old-source',
  scan_floor_at: new Date('2026-09-29T08:20:00Z'),
  admission_policy_revision: 'v1',
  admission_policy_hash: 'a'.repeat(64),
}
function fixture(rows = [checkpoint]) {
  const recording = createRecordingKysely(() => rows)
  const adapter: AtomicUnitSourceDiscoveryAdapter = {
    sourceFamily: 'email_message',
    admissionPolicyRevision: 'v1',
    admissionPolicyHash: 'a'.repeat(64),
    lookbackMs: 1,
    readAdmissionPolicy: vi.fn(async () => ({
      revision: 'v1',
      hash: 'a'.repeat(64),
      historyStartAt: null,
      historyEndAt: null,
      unboundedHistory: false,
    })),
    listTenantIds: vi.fn(async () => []),
    readCandidates: vi.fn(async () => [{ tenantId, sourceId: 'next-source', cursorAt: start }]),
    dispatch: vi.fn(async () => ({ status: 'skipped' as const, idempotent: false })),
  }
  const observe = (previous = {}, now = start, enabled = true) =>
    observeDiscoveryProgress(recording.db, {
      tenantId,
      now,
      previous,
      enabled,
      adapters: [adapter],
    })
  return { ...recording, adapter, observe }
}

describe('discovery stall monitoring', () => {
  it('warns only beyond one hour of unchanged cursor with pending work, independent of fresh scan/error counters', async () => {
    const f = fixture()
    const initial = await f.observe()
    expect(initial.findings).toEqual([])
    const boundary = await f.observe(initial.observations, new Date(+start + 3600000))
    expect(boundary.findings).toEqual([])
    const stalled = await f.observe(boundary.observations, new Date(+start + 3600001))
    expect(stalled.findings).toEqual([
      expect.objectContaining({ code: 'discovery', key: 'discovery:email_message' }),
    ])
    const again = await f.observe(stalled.observations, new Date(+start + 3900000))
    expect(again.findings).toEqual(stalled.findings) // same existing notification identity
    expect(f.adapter.dispatch).not.toHaveBeenCalled()
    expect(f.queries.every((q) => q.sql.startsWith('select'))).toBe(true)
    expect(f.queries[0].sql).toContain('"tenant_id" = $1')
    expect(f.queries[0].parameters[0]).toBe(tenantId)
    expect(f.queries[0].sql).toContain('"source_account_id" is null')
  })
  it('resets the stall on progress even at the same cursor timestamp (source id changed)', async () => {
    const f = fixture()
    const initial = await f.observe()
    const moved = fixture([{ ...checkpoint, cursor_source_id: 'new-source' }])
    const result = await moved.observe(initial.observations, new Date(+start + 7200000))
    expect(result.findings).toEqual([])
    expect(result.measuredKeys).toContain('discovery:email_message')
    expect(result.observations.email_message.waiting_since).toBe(
      new Date(+start + 7200000).toISOString()
    )
  })
  it('clears the measured warning when the queue drains; new work starts a fresh hour', async () => {
    const f = fixture()
    const initial = await f.observe()
    vi.mocked(f.adapter.readCandidates).mockResolvedValueOnce([])
    const drained = await f.observe(initial.observations, new Date(+start + 7200000))
    expect(drained.findings).toEqual([])
    expect(drained.observations).toEqual({})
    expect(drained.measuredKeys).toContain('discovery:email_message')
    expect((await f.observe(drained.observations, new Date(+start + 7300000))).findings).toEqual([])
  })
  it('preserves unknown reads without falsely resolving a prior warning or leaking errors', async () => {
    const f = fixture()
    const initial = await f.observe()
    vi.mocked(f.adapter.readCandidates).mockRejectedValue(new Error('private candidate content'))
    const result = await f.observe(initial.observations, new Date(+start + 7200000))
    expect(result.complete).toBe(false)
    expect(result.measuredKeys).toEqual([])
    expect(result.observations).toEqual(initial.observations)
    expect(JSON.stringify(result)).not.toContain('private candidate content')
  })
  it('does not scan a disabled lane or tenant, and resolves its discovery notifications', async () => {
    const f = fixture()
    const result = await f.observe({}, start, false)
    expect(result.measuredCodes).toEqual(['discovery'])
    expect(result.findings).toEqual([])
    expect(f.queries).toEqual([])
    expect(f.adapter.readCandidates).not.toHaveBeenCalled()
  })
  it('does not scan paused checkpoints or disabled current include policies', async () => {
    const paused = fixture([{ ...checkpoint, control_state: 'paused' }])
    expect((await paused.observe()).measuredKeys).toEqual(['discovery:email_message'])
    expect(paused.adapter.readCandidates).not.toHaveBeenCalled()
    const f = fixture()
    vi.mocked(f.adapter.readAdmissionPolicy!).mockResolvedValue(null)
    expect((await f.observe()).measuredKeys).toEqual(['discovery:email_message'])
    expect(f.adapter.readCandidates).not.toHaveBeenCalled()
  })
  it('asks a family that keeps a list for the list, never for a search from an empty cursor', async () => {
    const f = fixture()
    const cutoff = new Date('2026-10-22T08:00:00Z')
    const readWaiting = vi.fn(async (): Promise<{ sourceId: string } | null> => ({ sourceId: 'first' }))
    const observe = (previous = {}, now = start) => observeDiscoveryProgress(f.db, { tenantId, now, previous, enabled: true,
      sourceCutoffAt: cutoff, adapters: [{ ...f.adapter, readWaiting }] })
    const initial = await observe()
    expect(readWaiting).toHaveBeenCalledWith({ tenantId, sourceCutoffAt: cutoff })
    expect((await observe(initial.observations, new Date(+start + 3600001))).findings).toHaveLength(1)
    readWaiting.mockResolvedValue({ sourceId: 'second' })
    expect((await observe(initial.observations, new Date(+start + 3600001))).findings).toEqual([])
    readWaiting.mockResolvedValue(null)
    expect((await observe(initial.observations, new Date(+start + 3600001))).observations).toEqual({})
    expect(f.adapter.readCandidates).not.toHaveBeenCalled()
  })
  it('passes the Demo cutoff and exact cursor to the canonical candidate query as an existence read', async () => {
    const f = fixture()
    const cutoff = new Date('2026-10-22T08:00:00Z')
    await observeDiscoveryProgress(f.db, {
      tenantId,
      now: start,
      previous: {},
      enabled: true,
      sourceCutoffAt: cutoff,
      adapters: [f.adapter],
    })
    expect(f.adapter.readCandidates).toHaveBeenCalledWith({
      tenantId,
      scanFloorAt: cutoff,
      cursorAt: checkpoint.cursor_completed_at,
      cursorSourceId: checkpoint.cursor_source_id,
      limit: 1,
    })
    expect(f.queries[0].sql).toContain('"external_container_id" is null')
  })
})
