import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { RunInventoryService } from './RunInventoryService'

const jev = vi.hoisted(() => ({ read: vi.fn(async () => ({
  checked_at:'2026-11-11T16:00:00.000Z',last_success_at:null,last_failure_at:null,
  errors_since:null,errors_since_count:0,outage_started_at:null,rejudge_paused:false,pause_reason:null,status:'unknown',
})) }))
vi.mock('./JevOutageState', () => ({ readJevOutageState: jev.read }))

vi.mock('../ai-runtime/workloads/settingsProjection', () => ({
  buildAIWorkloadSettingsProjection: async () => ({ workloads: [] }),
}))
vi.mock('../processes/pipelineMonitoring', () => ({
  getPipelineMonitoringView: async () => ({}),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
type Internals = {
  readAgentSessionRuns(tenant: string): Promise<unknown[]>
  readCompanySetupRuns(tenant: string): Promise<unknown[]>
  readResearchRuns(tenant: string): Promise<unknown[]>
}

describe('RunInventory retained monitoring classifications', () => {
  it('compiles explicit test origin and structured cancellation ahead of failure accounting', async () => {
    const f = createRecordingKysely(() => [])
    await (new RunInventoryService(f.db) as unknown as Internals).readAgentSessionRuns(tenantId)
    const query = f.queries[0]!
    expect(query.parameters).toEqual([tenantId])
    expect(query.sql).toContain('where tenant_id = $1::uuid')
    expect(query.sql).toContain("tool_scope_snapshot_json->>'origin' as origin")
    expect(query.sql).toContain("when origin in ('acceptance', 'lane_test') then 'test_origin'")
    expect(query.sql).toContain("case when skip_reason is not null then 'skipped' else source_status end as status")
    expect(query.sql).toContain("stop_reason = 'cancelled_by_user' or decision_state_after = 'cancelled'")
    expect(query.sql.indexOf("then 'cancelled'")).toBeLessThan(query.sql.indexOf("when error_json is not null then 'failed'"))
    // No historical inference from timestamps, chat identity or error wording.
    expect(query.sql).not.toMatch(/chat_turn_id|error_json\s*->|ilike|\bsimilar to\b/u)
    expect(query.sql).toContain('group by group_key, source_status, skip_reason')
  })

  it('uses a same-tenant terminal planner as proof and limits age classification to unlinked legacy work', async () => {
    const f = createRecordingKysely(() => [])
    await (new RunInventoryService(f.db) as unknown as Internals).readResearchRuns(tenantId)
    const query = f.queries[0]!
    expect(query.parameters).toEqual([tenantId])
    expect(query.sql).toContain('planner.id = research.workplanner_run_id and planner.tenant_id = research.tenant_id')
    expect(query.sql).toContain('where research.tenant_id = $1::uuid')
    expect(query.sql).toContain("planner.status in ('partial', 'completed', 'failed', 'cancelled', 'timed_out')")
    expect(query.sql).toContain("research.execution_strategy = 'workplanner_v2'")
    const legacy = query.sql.slice(query.sql.indexOf("when research.status in ('queued', 'running')"))
    expect(legacy).toContain("research.execution_strategy = 'legacy_inline'")
    expect(legacy).toContain('and planner.id is null')
    expect(legacy).toContain("research.updated_at < now() - interval '7 days'")
    expect(legacy.slice(0, legacy.indexOf('then'))).not.toContain('waiting_for_user')
    expect(query.sql).toContain('from classified group by source_status, skip_reason')
    expect(query.sql).not.toMatch(/\blimit\b/iu)
  })

  it('shares Company Setup lifecycle grace, pending-event and work-gate policy without hiding fresh startup', async () => {
    const f = createRecordingKysely(() => [])
    await (new RunInventoryService(f.db) as unknown as Internals).readCompanySetupRuns(tenantId)
    const query = f.queries[0]!
    expect(query.parameters).toEqual([tenantId])
    expect(query.sql).toContain('task.id = result.task_id and task.tenant_id = result.tenant_id')
    expect(query.sql).toContain('where result.tenant_id = $1::uuid')
    expect(query.sql).toContain('session.tenant_id = task.tenant_id')
    expect(query.sql).toContain('pending.tenant_id = session.tenant_id')
    expect(query.sql).toContain('pending.session_id = session.id')
    expect(query.sql).toContain('pending.processed_at is null')
    expect(query.sql).toContain('make_interval(mins => 10)')
    expect(query.sql).toContain("= 'work_gate_'")
    expect(query.sql).toContain('session.next_recheck_at is null')
    expect(query.sql).toContain('session.awaiting_input = false')
    expect(query.sql).toContain("session.lock_status <> 'processing'")
    expect(query.sql).toContain("session_status is null and updated_at < now() - interval '7 days'")
    expect(query.sql).toContain("when session_status = 'stalled' then 'session_stalled'")
    expect(query.sql).toContain("coalesce(content_state, '') not in ('completed', 'failed')")
  })

  it('retains classified receipts and source statuses while excluding skips and cancellations from owed work and failures', async () => {
    const now = new Date().toISOString()
    const earlier = new Date(Date.now() - 1_000).toISOString()
    const old = new Date(Date.now() - 17 * 86_400_000).toISOString()
    const row = (status: string, n: number, patch: Record<string, unknown> = {}) => ({
      group_key: null, status, source_status: status, skip_reason: null,
      n, n24: n, n7: n, last_done_at: now, oldest_created_at: now, newest_created_at: now,
      ...patch,
    })
    // These are database result fixtures, not a JavaScript reimplementation of the SQL CASEs.
    const agent = [
      row('failed', 3, { group_key: 'manual', last_done_at: earlier }), // Unmarked historical failures remain product-counted.
      row('cancelled', 2, { group_key: 'manual', last_done_at: earlier }),
      row('completed', 143, { group_key: 'manual', last_done_at: earlier }),
      row('skipped', 2, { group_key: 'manual', source_status: 'failed', skip_reason: 'test_origin' }),
      row('skipped', 1, { group_key: 'manual', source_status: 'running', skip_reason: 'test_origin' }),
      row('failed', 11, { group_key: 'heartbeat' }),
    ]
    const research = [
      row('skipped', 2, { source_status: 'queued', skip_reason: 'parent_terminal', oldest_created_at: old, newest_created_at: old }),
      row('skipped', 1, { source_status: 'running', skip_reason: 'stale_legacy_inline', oldest_created_at: old, newest_created_at: old }),
      row('running', 1, { oldest_created_at: old, newest_created_at: old }), // Active owning planner, despite old facade.
      row('queued', 1), row('waiting_for_user', 1),
    ]
    const setup = [
      row('skipped', 1, { source_status: 'draft', skip_reason: 'session_terminal', oldest_created_at: old, newest_created_at: old }),
      row('skipped', 1, { source_status: 'draft', skip_reason: 'session_stalled', oldest_created_at: old, newest_created_at: old }),
      row('draft', 1), // Fresh startup without a session, still within grace.
      row('draft', 1, { oldest_created_at: old, newest_created_at: old }), // Existing current session must stay visible.
      row('final', 1),
    ]
    const f = createRecordingKysely((index) => {
      const statement = f.queries[index]!.sql
      if (statement.includes('from runtime_instance_heartbeat')) return [{
        status: 'running', last_seen_at: now, heartbeat_enabled: true,
        config: { worker_registered_queue_keys: ['ai_employee', 'evidence_research'] },
      }]
      if (statement.includes('from agent_session_run')) return agent
      if (statement.includes('from evidence_research_run as research')) return research
      if (statement.includes('from task_result as result')) return setup
      return []
    })
    const inventory = await new RunInventoryService(f.db).getInventory({ tenantId, userId: 'owner', observeOnly: true })
    const manual = inventory.entries.find((entry) => entry.key === 'agent_session.manual')!
    expect(manual.observed).toMatchObject({ failed_24h: 3, failed_7d: 3, pending: 0, count_24h: 143, stale_in_progress: 0 })
    expect(manual.observed.last_activity_at).toBe(earlier)
    expect(manual.breakdown.filter((item) => item.status === 'skipped').reduce((n, item) => n + item.count, 0)).toBe(3)
    expect(manual.breakdown).toContainEqual(expect.objectContaining({ status: 'skipped', source_status: 'failed', skip_reason: 'test_origin', count: 2 }))
    expect(inventory.entries.find((entry) => entry.key === 'agent_session.heartbeat')!.observed.failed_24h).toBe(11)
    for (const key of ['evidence_research', 'company.setup']) {
      const entry = inventory.entries.find((candidate) => candidate.kind !== 'queue_worker' && candidate.key === key)!
      expect(entry.observed.pending).toBe(key === 'company.setup' ? 2 : 3)
      expect(entry.observed.stale_in_progress).toBe(key === 'company.setup' ? 2 : 3)
      if (key === 'company.setup') expect(entry.observed).toMatchObject({ count_24h: 3, count_7d: 3 })
      expect(entry.reasons).toContainEqual({ code: 'stale_running_rows', detail: key === 'company.setup' ? '2' : '3' })
      expect(entry.breakdown.filter((item) => item.status === 'skipped').every((item) => item.source_status && item.skip_reason)).toBe(true)
    }
    expect(f.queries.every((query) => !/^\s*(insert|update|delete|alter|create)\b/iu.test(query.sql))).toBe(true)
  })
})

describe('S-01 stored owner recovery in the existing workload row', () => {
  it('keeps owner receipts separate in the probe cache and retains the measured outage interval', async () => {
    const scopedTenant = '11111111-1111-4111-8111-000000000835'
    const outageStarted = '2026-11-10T13:20:00.000Z'
    const recoveredAt = '2026-11-11T11:24:00.000Z'
    const f = createRecordingKysely((index) => {
      const statement = f.queries[index]!
      if (!statement.sql.includes('from public.email_index_classification')) return []
      const owner = statement.parameters[1]
      return [{ unjudged: owner === 'test-owner-a' ? 14 : 2, due: 2, noise: 4, signal: 3,
        oldest_unjudged_at: outageStarted, latest_unjudged_at: recoveredAt,
        oldest_noise_at: outageStarted, latest_noise_at: recoveredAt,
        oldest_signal_at: outageStarted, latest_signal_at: recoveredAt,
        outage_started_at: outageStarted, outage_last_refusal_at: '2026-11-11T11:10:00.000Z',
        recovered_at: recoveredAt, outage_refusals: 7 }]
    })
    const service = new RunInventoryService(f.db)
    const first = await service.getInventory({ tenantId: scopedTenant, userId: 'test-owner-a', observeOnly: true })
    const second = await service.getInventory({ tenantId: scopedTenant, userId: 'test-owner-b', observeOnly: true })
    const find = (inventory: typeof first) => inventory.entries.find(row => row.kind === 'ai_workload' && row.key === 'email.index_classification')!
    expect(find(first).observed.pending).toBe(14)
    expect(find(second).observed.pending).toBe(2)
    expect(find(first).observed.oldest_pending_at).toBe(outageStarted)
    expect(find(first).breakdown).toContainEqual(expect.objectContaining({
      key: 'Jev-Ausfall (HTTP 402; beobachtet in 30 Tagen)', status: 'recovered', count: 7,
      oldest_at: outageStarted, last_at: recoveredAt,
    }))
    expect(find(first).breakdown).toContainEqual(expect.objectContaining({ status: 'retry_due', count: 2 }))
    expect(find(first).breakdown).toContainEqual(expect.objectContaining({ status: 'signal', count: 3 }))
    const queries = f.queries.filter(query => query.sql.includes('from public.email_index_classification'))
    expect(queries).toHaveLength(2)
    for (const [index, query] of queries.entries()) {
      const owner = index === 0 ? 'test-owner-a' : 'test-owner-b'
      expect(query.parameters).toEqual([scopedTenant, owner, scopedTenant, owner])
      expect(query.sql).toContain('a.actor_user_id=$2::uuid')
      expect(query.sql).toContain('user_id=$4::uuid')
      expect(query.sql).toContain("a.workload='email.index_classification'")
      expect(query.sql).toContain("a.started_at>now()-interval '30 days'")
      // Recovery is an actual successful provider attempt after the last refusal, never an old
      // failure receipt's created_at/updated_at or an inferred status.
      expect(query.sql).toContain('started_at>(select at from last_refusal)')
      expect(query.sql).not.toMatch(/\b(update|insert|delete)\b/iu)
    }
  })
})


describe('W0 shared Jev health in the existing inventory card', () => {
  it('uses the shared stop-rule result with separate owner probe identities', async () => {
    const tenant='11111111-1111-4111-8111-000000000565'
    const state={checked_at:'2026-11-11T16:00:00.000Z',last_success_at:'2026-11-11T15:00:00.000Z',
      last_failure_at:'2026-11-11T15:59:00.000Z',errors_since:'2026-11-11T15:59:00.000Z',errors_since_count:1,
      outage_started_at:'2026-11-11T15:59:00.000Z',rejudge_paused:true,pause_reason:'http_402',status:'outage'}
    jev.read.mockResolvedValueOnce(state as never).mockResolvedValueOnce({...state,errors_since_count:2} as never)
    const fixture=createRecordingKysely(()=>[]),service=new RunInventoryService(fixture.db)
    const first=await service.getInventory({tenantId:tenant,userId:'test-jev-a',observeOnly:true})
    const second=await service.getInventory({tenantId:tenant,userId:'test-jev-b',observeOnly:true})
    expect(first.jev).toEqual(state)
    expect(second.jev).toEqual({...state,errors_since_count:2})
    expect(jev.read).toHaveBeenCalledWith(fixture.db,{tenantId:tenant,userId:'test-jev-a'})
    expect(jev.read).toHaveBeenCalledWith(fixture.db,{tenantId:tenant,userId:'test-jev-b'})
    expect(fixture.queries.every(query=>!/^\s*(insert|update|delete)\b/iu.test(query.sql))).toBe(true)
  })

  it('keeps an unavailable shared health read unknown rather than manufacturing a healthy zero', async () => {
    jev.read.mockRejectedValueOnce(new Error('stored provider history unavailable'))
    const fixture=createRecordingKysely(()=>[])
    const inventory=await new RunInventoryService(fixture.db).getInventory({
      tenantId:'11111111-1111-4111-8111-000000000566',userId:'test-jev-probe-failure',observeOnly:true,
    })
    expect(inventory.jev).toBeNull()
    expect(inventory.probes).toContainEqual(expect.objectContaining({source:'jev_outage_state:test-jev-probe-failure',ok:false}))
  })
})
