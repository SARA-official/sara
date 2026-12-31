import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { getPreparationRuntimeAdapter } from './PreparationLaneRegistry'
import { PreparedWorkAdmissionService } from './PreparedWorkAdmissionService'
import {
  CHAT_MEMORY_APPLY_VERSION, chatMemoryApplyIdempotencyKey, lockChatMemoryApplyLease,
  requireChatMemoryApplyBinding,
} from './PreparedChatMemoryApply'

const tenantId = '00000000-0000-4000-8000-000000000001'
const id = '10000000-0000-4000-8000-000000000001'
const lease = { tenantId, preparedJobId: id, workerId: 'TEST-memory-apply-worker', leaseGeneration: 2 }
const binding = () => ({ schema_version: CHAT_MEMORY_APPLY_VERSION,
  generation_prepared_job_id: id, generation_run_id: id, first_answer_checkpoint_id: id,
  journal_digest: 'a'.repeat(64), proposal_count: 3,
  source: { tenantId, turnId: id, sessionId: id, sourceRunId: id, threadId: id,
    requestedByUserId: id, userMessageId: id, replyMessageId: id } })

describe('TEST prepared chat memory apply contract', () => {
  it('uses the existing Demo queue and only the exact apply variant', () => {
    expect(getPreparationRuntimeAdapter('prepared.atomic_unit', undefined, CHAT_MEMORY_APPLY_VERSION, 'demo'))
      .toMatchObject({ discriminator: 'chat_memory_apply', requirementKeys: undefined,
        variants: [CHAT_MEMORY_APPLY_VERSION], heartbeatLaneId: 'prepared.advance', queue: 'queue.demo.heartbeat.prepared' })
    expect(getPreparationRuntimeAdapter('prepared.atomic_unit', undefined, 'chat_memory_apply.v2', 'demo')).toBeNull()
  })
  it('requires immutable journal identity and original server source scope', () => {
    expect(requireChatMemoryApplyBinding(binding())).toEqual(binding())
    expect(chatMemoryApplyIdempotencyKey(tenantId, binding()))
      .toBe(`${CHAT_MEMORY_APPLY_VERSION}:${tenantId}:${id}:${id}`)
    expect(() => requireChatMemoryApplyBinding({ ...binding(), journal_digest: 'TEST wording' })).toThrow('MEMORY_APPLY_BINDING_INVALID')
    expect(() => requireChatMemoryApplyBinding({ ...binding(), proposal_count: -1 })).toThrow('MEMORY_APPLY_BINDING_INVALID')
    expect(() => requireChatMemoryApplyBinding({ ...binding(), source: {} })).toThrow('MEMORY_APPLY_BINDING_INVALID')
  })
  it('requires an enclosing transaction for the canonical write gate', async () => {
    const { db } = createRecordingKysely(() => [])
    try { await expect(lockChatMemoryApplyLease(db, lease)).rejects.toThrow('MEMORY_APPLY_TRANSACTION_REQUIRED') }
    finally { await db.destroy() }
  })
  it.each([false, true])('late/stale lease cannot write; live=%s', async live => {
    // Gate, locked row, post-lock clock check, active-peer query (only for a live lease).
    const { db, queries } = createRecordingKysely(i => i === 1 || (i === 2 && live) ? [{ id }] : [])
    try {
      expect(await db.transaction().execute(trx => lockChatMemoryApplyLease(trx, lease))).toBe(live)
      expect(queries[0].sql).toContain('pg_advisory_xact_lock')
      expect(queries[0].parameters).toContain(`${CHAT_MEMORY_APPLY_VERSION}:${tenantId}`)
      expect(queries[1].sql).toContain('for update')
      expect(queries[2].sql).toContain('clock_timestamp()')
      expect(queries[2].parameters).toEqual([tenantId, id, 'running', lease.workerId, '2'])
      if (live) {
        expect(queries[3].parameters).toContain(tenantId)
        expect(queries[3].parameters).toContain(CHAT_MEMORY_APPLY_VERSION)
        expect(queries[3].sql).toContain('"id" !=')
      }
    } finally { await db.destroy() }
  })
  it('refuses an active peer across users before legacy-untracked admission', async () => {
    const { db, queries } = createRecordingKysely(i => i === 0 ? [{
      id, lane: 'prepared.atomic_unit', job_version: CHAT_MEMORY_APPLY_VERSION,
      priority_class: 'p3', created_at: new Date(), requirement_id: null, lane_registry_hash: 'old',
    }] : i === 2 ? [{ id: 'TEST-other-user-apply' }] : [])
    try {
      const result = await db.transaction().execute(trx => new PreparedWorkAdmissionService(trx).evaluate({ tenantId, preparedJobId: id }))
      expect(result).toMatchObject({ admitted: false, reason: 'tenant_concurrency_limit' })
      expect(queries[1].sql).toContain('pg_advisory_xact_lock')
      expect(queries[2].sql).not.toContain('user_id')
      expect(queries[2].parameters).toContain(tenantId)
    } finally { await db.destroy() }
  })
})
