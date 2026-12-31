import { describe, expect, it } from 'vitest'
import { PreparedWorkLedgerService, priorityClassFromNumeric } from './PreparedWorkLedgerService'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'

describe('PreparedWorkLedgerService priority classes', () => {
  it('keeps interactive work ahead of routine and backfill work', () => {
    expect(priorityClassFromNumeric(0)).toBe('p0')
    expect(priorityClassFromNumeric(20)).toBe('p0')
    expect(priorityClassFromNumeric(21)).toBe('p1')
    expect(priorityClassFromNumeric(60)).toBe('p2')
    expect(priorityClassFromNumeric(80)).toBe('p3')
    expect(priorityClassFromNumeric(100)).toBe('p4')
    expect(priorityClassFromNumeric(101)).toBe('p5')
  })
})

describe('PreparedWorkLedgerService correction tenant context', () => {
  const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const claim = { tenantId, preparedJobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', workerId: 'worker', leaseSeconds: 60 }

  it('uses the trusted item tenant for global-platform claim and keeps its persisted proof', async () => {
    const contexts: unknown[] = []
    const { db, queries } = createRecordingKysely((index) => {
      contexts.push(getDatabaseTenantContext())
      return index === 2 ? [{ id: claim.preparedJobId, lane: 'prepared.embedding', priority_class: 'p3',
        created_at: new Date(), run_after: new Date(), requirement_id: null,
        job_version: 'prepared.atomic-correction-representation.v1' }] : []
    })
    await runWithDatabaseTenantContext({ isPlatformAdmin: true, tenantRole: 'platform_worker' }, () =>
      new PreparedWorkLedgerService(db).claim(claim))
    expect(contexts.every((context: any) => context.tenantId === tenantId && context.isPlatformAdmin === true)).toBe(true)
    expect(queries.find((query) => query.sql.startsWith('update'))?.sql).toContain("correction.transition_type='user_correct'")
    expect(queries.find((query) => query.sql.startsWith('update'))?.sql).toContain("jsonb_build_object('job_started_at'")
  })

  it('recovers under the existing explicit tenant scope with the same correction proof', async () => {
    const contexts: unknown[] = []
    const { db, queries } = createRecordingKysely(() => { contexts.push(getDatabaseTenantContext()); return [] })
    await runWithDatabaseTenantContext({ isPlatformAdmin: true }, () =>
      new PreparedWorkLedgerService(db).recoverExpired({ tenantId, limit: 1,
        sourceCutoffAt: new Date('2026-09-29T00:00:00Z') }))
    expect(contexts).toEqual([expect.objectContaining({ tenantId, userId: null, isPlatformAdmin: true })])
    expect(queries[0]!.sql).toContain("correction.transition_type='user_correct'")
  })

  it('rejects an existing different tenant context before claim or recovery SQL', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const ledger = new PreparedWorkLedgerService(db)
    await runWithDatabaseTenantContext({ tenantId: 'other', userId: 'actor' }, async () => {
      await expect(ledger.claim(claim)).rejects.toThrow('POLICY_TENANT_MISMATCH')
      await expect(ledger.recoverExpired({ tenantId, limit: 1 })).rejects.toThrow('POLICY_TENANT_MISMATCH')
    })
    expect(queries).toHaveLength(0)
  })
})

describe('TEST journal apply lease fencing', () => {
  const input = { tenantId: '00000000-0000-4000-8000-000000000001',
    preparedJobId: '10000000-0000-4000-8000-000000000001',
    workerId: 'TEST-memory-apply', leaseGeneration: 2, leaseSeconds: 60 }
  it('cannot renew an expired apply lease, even with a caller-provided old clock', async () => {
    const { db, queries } = createRecordingKysely(i => i === 0
      ? [{ lane: 'prepared.atomic_unit', job_version: 'chat_memory_apply.v1' }]
      : i === 2 ? [{ id: input.preparedJobId }] : [])
    try {
      expect(await new PreparedWorkLedgerService(db).extendLease({ ...input, now: new Date(0) })).toBeNull()
      expect(queries[1].sql).toContain('pg_advisory_xact_lock')
      expect(queries[2].sql).toContain('for update')
      expect(queries[3].sql).toContain('clock_timestamp()')
      expect(queries.some(query => query.sql.startsWith('update'))).toBe(false)
    } finally { await db.destroy() }
  })
  it('does not enter a canonical write after lease loss', async () => {
    const { db } = createRecordingKysely(i => i === 1 ? [{ id: input.preparedJobId }] : [])
    let committed = false
    try {
      await expect(new PreparedWorkLedgerService(db).withChatMemoryApplyLease(input, async () => { committed = true }))
        .rejects.toThrow('MEMORY_APPLY_LEASE_LOST')
      expect(committed).toBe(false)
    } finally { await db.destroy() }
  })
})

describe('TEST immutable apply handoff', () => {
  it('rejects another journal under the same logical pass/checkpoint key', async () => {
    const id = '10000000-0000-4000-8000-000000000001'
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const memory_apply = { schema_version: 'chat_memory_apply.v1', generation_prepared_job_id: id,
      generation_run_id: id, first_answer_checkpoint_id: id, journal_digest: 'a'.repeat(64), proposal_count: 3,
      source: { tenantId, turnId: id, sessionId: id, sourceRunId: id, threadId: id,
        requestedByUserId: id, userMessageId: id, replyMessageId: id } }
    const { db, queries } = createRecordingKysely(() => [{
      metrics_json: { memory_apply: { ...memory_apply, journal_digest: 'b'.repeat(64) } },
    }])
    try {
      await expect(db.transaction().execute(trx => new PreparedWorkLedgerService(trx).ensure({
        tenantId, lane: 'prepared.atomic_unit', requirementKey: null, jobVersion: 'chat_memory_apply.v1',
        sourceJobTable: 'chat_turn', sourceJobId: id, sourceHash: 'c'.repeat(64),
        idempotencyKey: `chat_memory_apply.v1:${tenantId}:${id}:${id}`, metrics: { memory_apply },
      }))).rejects.toThrow('PREPARED_WORK_IDEMPOTENCY_CONFLICT')
      expect(queries.some(q => /^(insert|update)/.test(q.sql))).toBe(false)
    } finally { await db.destroy() }
  })
})
