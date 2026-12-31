import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import { proactiveWakeReconciliationQuery } from './ProactiveWakeReconciliation'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', sessionId: 'b08688cc-339d-464b-89df-891aa3b4402a',
  threadId: 'd661344e-7c02-4d4e-a047-ba8c76674cae', userId: '84485db2-0c69-411a-bb35-39eeb31349f1' }
describe('materialized proactive wake reconciliation', () => {
  it('extracts join/filter payload fields only inside the materialized cohort and preserves every fence and write', async () => {
    const db = new Kysely({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
      createIntrospector: d => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } })
    try {
      const q = proactiveWakeReconciliationQuery(scope).compile(db)
      const [cohort, update] = q.sql.split('UPDATE agent_session_pending_event')
      expect(cohort).toContain('WITH w AS MATERIALIZED')
      for (const key of ['chat_turn_id', 'cadence_key', 'outcome']) expect(cohort.match(new RegExp(`event_payload->>'${key}'`, 'g'))).toHaveLength(1)
      expect(update).not.toContain('event_payload->>')
      for (const expression of ['w.tid=turn.id::text', 'turn.tenant_id=w.tenant_id', 'turn.agent_session_id=w.session_id',
        'turn.thread_id=$3::uuid', 'turn.requested_by_user_id=$4::uuid', 'wake.id=w.id', 'wake.tenant_id=w.tenant_id', 'wake.session_id=w.session_id', '(w.has_cadence OR w.processed_at IS NULL)',
        "turn.status IN ('completed','failed','cancelled')", 'turn.completed_at IS NOT NULL',
        '(w.processed_at IS NULL OR w.outcome IS DISTINCT FROM turn.status)', 'processed_at=turn.completed_at',
        "event_payload=wake.event_payload || jsonb_build_object('outcome', turn.status,",
        "'completed_at', turn.completed_at, 'failure_code', turn.terminal_reason)"]) expect(update).toContain(expression)
      expect(q.parameters).toEqual([scope.tenantId, scope.sessionId, scope.threadId, scope.userId])
      expect(cohort).toContain('wake.tenant_id=$1::uuid')
      expect(cohort).toContain('wake.session_id=$2::uuid')
      expect(cohort).toContain("wake.event_type='proactive.wakeup'")
      // Keep the old text equality: malformed/missing turn IDs remain non-matches, not UUID-cast errors.
      expect(update).not.toContain('w.tid::uuid')
    } finally { await db.destroy() }
  })
})
