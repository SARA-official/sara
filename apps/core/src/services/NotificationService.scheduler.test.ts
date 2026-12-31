import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

const T = '00000000-0000-4000-8000-000000000101', U = '00000000-0000-4000-8000-000000000102'
const S = '00000000-0000-4000-8000-000000000103', W = '00000000-0000-4000-8000-000000000104'
const other = '00000000-0000-4000-8000-000000000199'
const input = { tenantId: T, userId: U, title: 'B konnte nicht geweckt werden', message: 'Ich konnte nicht starten.',
  sourceKey: `proactive.wakeup:${W}`, sourceLabel: 'Mein Weckruf', entityType: 'proactive_wake_failure', entityId: W,
  href: '/settings/sara/proactive', urgency: 'time_critical' as const, needsDecision: false,
  provenance: { actor: 'proactive_scheduler' as const, requested_by_user_id: U, session_id: S, wake_id: W } }

function fixture() {
  const queries: CompiledQuery[] = [], notifications: Record<string, any>[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (q.sql.includes('from user_profiles p')) return { rows: [{ id: 'profile' }] }
    if (q.sql.includes('SELECT wake.id FROM agent_session_pending_event')) {
      return { rows: JSON.stringify(q.parameters) === JSON.stringify([U,T,S,W,U]) ? [{ id: W }] : [] }
    }
    if (q.sql.startsWith('insert into "user_notification"')) {
      const columns = q.sql.match(/\(([^)]+)\) values/)![1].split(',').map(column => column.trim().replaceAll('"',''))
      notifications.push(Object.fromEntries(columns.map((column, i) => [column, q.parameters[i]])))
      return { rows: [], numAffectedRows: 1n }
    }
    if (q.sql.includes('from "user_notification"')) return { rows: notifications }
    return { rows: [], numAffectedRows: 0n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, service: new NotificationService(db), queries, notifications }
}

describe('9.8 W1 scheduler failure bell through existing Sara Info', () => {
  it('allows an exact current tenant/user/B/wake without inventing any run or step, and dedupes', async () => {
    const f = fixture()
    try {
      const first = await f.service.notifySaraInfo(input)
      expect(first.created).toBe(true)
      expect((await f.service.notifySaraInfo(input)).created).toBe(false)
      expect(f.notifications).toHaveLength(1)
      expect(f.notifications[0]!.metadata.provenance).toEqual(input.provenance)
      expect(f.notifications[0]!.metadata.provenance).not.toHaveProperty('run_id')
      expect(f.notifications[0]!.metadata.provenance).not.toHaveProperty('step_id')
      const check = f.queries.find(q => q.sql.includes('SELECT wake.id FROM agent_session_pending_event'))!
      expect(check.sql).toContain('binding.tenant_id=wake.tenant_id')
      expect(check.sql).toContain("binding.value->>'session_id'=wake.session_id::text")
      expect(check.sql).toContain("wake.event_payload->>'execution_principal'")
      expect(check.sql).toContain('FOR SHARE OF wake, binding')
      expect(f.queries.some(q => q.sql.includes('from "agent_session_run"'))).toBe(false)
    } finally { await f.db.destroy() }
  })
  it.each(['tenant', 'user', 'session', 'wake', 'principal', 'entity', 'source'])(
    'denies a mismatched %s even when the recipient has a membership', async mismatch => {
      const f = fixture(), request = structuredClone(input)
      if (mismatch === 'tenant') request.tenantId = other
      if (mismatch === 'user') { request.userId = other; request.provenance.requested_by_user_id = other }
      if (mismatch === 'session') request.provenance.session_id = other
      if (mismatch === 'wake') { request.provenance.wake_id = other; request.entityId = other; request.sourceKey = `proactive.wakeup:${other}` }
      if (mismatch === 'principal') request.provenance.requested_by_user_id = other
      if (mismatch === 'entity') request.entityType = 'task'
      if (mismatch === 'source') request.sourceKey = 'task:unrelated'
      try {
        await expect(f.service.notifySaraInfo(request)).rejects.toThrow('SARA_INFO_SOURCE_SCOPE_MISMATCH')
        expect(f.notifications).toHaveLength(0)
      } finally { await f.db.destroy() }
    })
})
