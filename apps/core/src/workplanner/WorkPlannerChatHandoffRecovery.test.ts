import { afterEach, describe, expect, it, vi } from 'vitest'

import { NotificationService } from '../services/NotificationService'
import { ChatTurnLifecycleService } from '../services/chat/ChatTurnLifecycleService'
import { ToolBrokerRunService } from '../toolbroker/ToolBrokerRunService'
import { EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA } from '../services/evidence-research/ResearchSynthesisSelection'
import { createRecordingKysely } from '../tests/recording-kysely'
import { WorkPlannerChatHandoffService } from './WorkPlannerChatHandoffService'
import { EvidenceResearchStore } from './EvidenceResearchStore'

// Receipt recovery must not start research. Avoid the unrelated eager research/tool-runtime
// singleton cycle while retaining the real handoff service and Broker status CAS below.
vi.mock('../services/EvidenceResearchRunService', () => ({
  EvidenceResearchRunService: class {
    constructor() { throw new Error('Receipt recovery must not construct a research operation') }
  },
  evidenceResearchRunService: {},
}))

type RecoveryState = {
  tenantId: string
  failedAttempts: number
  state: 'retry_pending' | 'needs_attention' | null
}

function recoveryDb(initial: Partial<RecoveryState> = {}) {
  const state: RecoveryState = {
    tenantId: 'tenant-a',
    failedAttempts: 0,
    state: null,
    ...initial,
  }
  let recording: ReturnType<typeof createRecordingKysely>
  recording = createRecordingKysely(index => {
    const query = recording.queries[index]
    const normalizedSql = query.sql.toLowerCase()

    if (normalizedSql.includes('from "workplanner_run" as "planner"')) {
      const tenantId = query.parameters.find(value => typeof value === 'string' && value.startsWith('tenant-'))
      if (tenantId !== state.tenantId || state.state === 'needs_attention') return []
      return [{
        id: 'run-1',
        requested_by: 'owner-user',
        metrics_json: state.state
          ? { chat_handoff_recovery: { failed_attempts: state.failedAttempts, state: state.state } }
          : {},
        broker_requested_by: 'broker-user',
        source_run_id: 'source-run-1',
        thread_id: 'thread-1',
      }]
    }

    if (normalizedSql.startsWith('update "workplanner_run"')) {
      if (normalizedSql.includes('jsonb_set')) {
        state.failedAttempts = Math.min(3, state.failedAttempts + 1)
        state.state = state.failedAttempts >= 3 ? 'needs_attention' : 'retry_pending'
        return [{
          metrics_json: {
            chat_handoff_recovery: { failed_attempts: state.failedAttempts, state: state.state },
          },
        }]
      }
      if (normalizedSql.includes("metrics_json - 'chat_handoff_recovery'")) {
        state.failedAttempts = 0
        state.state = null
      }
    }

    return []
  })
  return { ...recording, state }
}

afterEach(() => vi.restoreAllMocks())

describe('terminal research reconciliation', () => {
  it('projects terminal planner state independently of delivery and excludes canonical final packs', async () => {
    let store: ReturnType<typeof createRecordingKysely>
    store = createRecordingKysely(index => {
      const query = store.queries[index]
      if (query.sql.includes('FROM evidence_research_run research')) {
        return [{ id: 'research-1', planner_status: 'failed', status_message: 'Failed',
          coverage_json: { coverage_gaps: ['mailbox'] }, partial_result_json: { evidence: 'retained' } }]
      }
      return []
    })
    const project = vi.spyOn(EvidenceResearchStore.prototype, 'projectWorkPlannerRun').mockResolvedValue({} as any)
    await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' })
    expect(project).toHaveBeenCalledWith({ tenantId: 'tenant-a', runId: 'research-1',
      plannerStatus: 'failed', statusMessage: 'Failed', coverage: { coverage_gaps: ['mailbox'] },
      partialResult: { evidence: 'retained' } })
    const scan = store.queries.find(query => query.sql.includes('FROM evidence_research_run research'))!
    expect(scan.sql).toContain("research.status IN ('running', 'queued')")
    expect(scan.sql).toContain("planner.status IN ('failed', 'timed_out', 'cancelled')")
    expect(scan.sql).toContain("research.result_json->>'schema' IS DISTINCT FROM")
    expect(scan.sql).toContain('FOR UPDATE OF research SKIP LOCKED')
    expect(scan.parameters).toEqual(expect.arrayContaining(['tenant-a', EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA]))
  })
})

describe('WorkPlannerChatHandoffService recovery failure cap', () => {
  it('persists three failures across service instances, scopes the run, and notifies once', async () => {
    const store = recoveryDb()
    const notify = vi.spyOn(NotificationService.prototype, 'notifyWorkPlannerNeedsAttention')
      .mockResolvedValue()
    const deliver = vi.spyOn(WorkPlannerChatHandoffService.prototype, 'deliverForRun')
      .mockRejectedValue(Object.assign(new Error('private provider detail'), { code: 'bad/code' }))

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' })
      expect(result).toEqual({ scanned: 1, delivered: 0, failed: 1 })
      expect(store.state.failedAttempts).toBe(attempt)
    }

    expect(store.state.state).toBe('needs_attention')
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      userId: 'owner-user',
      runId: 'run-1',
      sourceRunId: 'source-run-1',
      threadId: 'thread-1',
    })

    const exhausted = await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' })
    const otherTenant = await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-b' })
    expect(exhausted).toEqual({ scanned: 0, delivered: 0, failed: 0 })
    expect(otherTenant).toEqual({ scanned: 0, delivered: 0, failed: 0 })
    expect(deliver).toHaveBeenCalledTimes(3)

    const recoveryUpdates = store.queries.filter(query => query.sql.toLowerCase().includes('jsonb_set'))
    expect(recoveryUpdates).toHaveLength(3)
    for (const query of recoveryUpdates) {
      expect(query.parameters).toContain('tenant-a')
      expect(query.parameters).toContain('run-1')
      expect(query.parameters).toContain('HANDOFF_RECOVERY_FAILED')
      expect(query.parameters).not.toContain('private provider detail')
    }
    const scopedScans = store.queries.filter(query => query.sql.toLowerCase().includes('from "workplanner_run" as "planner"'))
    expect(scopedScans.map(query => query.parameters)).toEqual(
      expect.arrayContaining([expect.arrayContaining(['tenant-a']), expect.arrayContaining(['tenant-b'])]),
    )
  })

  it('clears an earlier failure streak after a non-failing not-ready result', async () => {
    const store = recoveryDb({ failedAttempts: 2, state: 'retry_pending' })
    const notify = vi.spyOn(NotificationService.prototype, 'notifyWorkPlannerNeedsAttention')
      .mockResolvedValue()
    const deliver = vi.spyOn(WorkPlannerChatHandoffService.prototype, 'deliverForRun')
      .mockResolvedValue({
        kind: 'not_ready', workplanner_run_id: 'run-1', broker_run_id: 'broker-1', chat: null,
      } as any)

    const recovered = await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' })
    expect(recovered).toEqual({ scanned: 1, delivered: 0, failed: 0 })
    expect(store.state).toMatchObject({ failedAttempts: 0, state: null })

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' })
      expect(result.scanned).toBe(1)
    }
    expect(deliver).toHaveBeenCalledTimes(5)
    expect(notify).not.toHaveBeenCalled()
  })

  it('retains the intervention marker when notification provenance is unavailable', async () => {
    const store = recoveryDb({ failedAttempts: 2, state: 'retry_pending' })
    vi.spyOn(NotificationService.prototype, 'notifyWorkPlannerNeedsAttention')
      .mockRejectedValue(new Error('NOTIFICATION_SOURCE_RUN_UNAVAILABLE'))
    const deliver = vi.spyOn(WorkPlannerChatHandoffService.prototype, 'deliverForRun')
      .mockRejectedValue(Object.assign(new Error('database failure'), { code: '42P10' }))
    expect(await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' }))
      .toEqual({ scanned: 1, delivered: 0, failed: 1 })
    expect(store.state).toMatchObject({ failedAttempts: 3, state: 'needs_attention' })
    expect(store.queries.some(q => q.sql.startsWith('ROLLBACK TO SAVEPOINT'))).toBe(true)
    expect(await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' }))
      .toEqual({ scanned: 0, delivered: 0, failed: 0 })
    expect(deliver).toHaveBeenCalledTimes(1)
  })
})


function closingReceiptDb(plannerStatus = 'partial') {
  const bucket = { reviewed: 1, discovered: 1, pending: 0, unavailable: 0 }
  const report = {
    schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA, status: 'partial',
    research_run_ref: 'evidence_research_run:research-1', dossier_ref: 'evidence_research_run:research-1',
    coverage_goal: 'sufficient', answer: 'Already delivered reviewed report.', evidence_refs: [], limitations: ['Partial scope.'],
    report_kind: 'closing', report_revision: 2, report_scope_revision: 0, report_at: '2026-11-05T20:00:00Z',
    coverage: { status: 'partial', requested_goal: 'sufficient',
      completed: { count: 1, scopes: ['mail'] }, pending: { count: 0, scopes: [] },
      blocked: { count: 0, scopes: [] }, uncovered: { count: 0, scopes: [] }, next_cursors: [],
      source_review: { mails: bucket, threads: bucket, attachments: bucket, total_scope_known: true } },
  }
  const planner: any = { id: 'run-1', tenant_id: 'tenant-a', parent_broker_run_id: 'broker-1',
    capability_id: 'workspace.evidence-research', status: plannerStatus, cancel_requested_at: null, metrics_json: {} }
  const broker: any = { id: 'broker-1', tenant_id: 'tenant-a', capability_id: 'workspace.evidence-research',
    status: 'executing', surface: 'chat', agent_session_id: 'session-1', agent_session_run_id: 'origin-1',
    execution_snapshot_json: {}, metrics_json: { existing: true }, result_json: { existing_result: true },
    cancel_requested_at: null, completed_at: null }
  const research: any = { id: 'research-1', tenant_id: 'tenant-a', workplanner_run_id: 'run-1',
    tool_broker_run_id: 'broker-1', execution_strategy: 'workplanner_v2', status: 'completed_with_warnings',
    user_id: 'user-1', thread_id: 'thread-1', chat_turn_id: 'turn-1', input_json: { _scope_revision: 0 },
    final_message_id: 'message-1', cancelled_at: null, created_at: new Date('2026-11-05T19:00:00Z'),
    interim_result_json: { chat_report: report, chat_report_delivery: {
      report_kind: 'closing', report_revision: 2, message_id: 'message-1' } } }
  const message: any = { id: 'message-1', thread_id: 'thread-1', role: 'assistant',
    agent_session_id: 'session-1', chat_turn_id: 'turn-1', message_params: {
    research_report_kind: 'closing', research_report_revision: 2, research_report_run_id: 'research-1' } }
  let failCasOnce = false
  let cancelAtBrokerLock = false
  let recording: ReturnType<typeof createRecordingKysely>
  recording = createRecordingKysely(index => {
    const q = recording.queries[index], text = q.sql.toLowerCase()
    if (text.includes('from "workplanner_run" as "planner"')) {
      if (broker.status !== 'executing' || !q.parameters.includes('tenant-a')) return []
      return [{ id: planner.id, requested_by: 'user-1', metrics_json: {}, broker_requested_by: 'user-1',
        source_run_id: 'origin-1', thread_id: 'thread-1' }]
    }
    if (text.startsWith('update "tool_broker_run"')) {
      if (failCasOnce) { failCasOnce = false; throw new Error('interrupted after receipt before broker CAS') }
      broker.status = q.parameters[0]; broker.completed_at = new Date()
      return [{ ...broker }]
    }
    if (text.includes('from "workplanner_run"')) return q.parameters.includes(planner.tenant_id) ? [{ ...planner }] : []
    if (text.includes('from "tool_broker_run"')) {
      if (text.includes('for update') && cancelAtBrokerLock) broker.cancel_requested_at = new Date()
      return q.parameters.includes(broker.tenant_id) ? [{ ...broker }] : []
    }
    if (text.includes('from "evidence_research_run"')) return q.parameters.includes(research.tenant_id) ? [{ ...research }] : []
    if (text.includes('from "agent_session_run"')) return [{ chat_turn_id: 'turn-1', session_id: 'session-1' }]
    if (text.includes('from "chat_messages"')) return q.parameters.includes(message.id) && q.parameters.includes(message.thread_id) ? [{ ...message }] : []
    throw new Error(`Unexpected query in receipt-only replay: ${q.sql}`)
  })
  return { ...recording, planner, broker, research, message, report,
    interruptNextCas: () => { failCasOnce = true }, cancelAtBrokerLock: () => { cancelAtBrokerLock = true } }
}

describe('research closing receipt broker recovery', () => {
  it('replays an interruption after the receipt via the existing CAS without any new delivery', async () => {
    const store = closingReceiptDb()
    const finalize = vi.spyOn(ChatTurnLifecycleService.prototype, 'finalizeBackgroundDependencyResult')
    const notify = vi.spyOn(NotificationService.prototype, 'notifyResultReady')
    const transition = vi.spyOn(ToolBrokerRunService.prototype, 'transition')
    const receipt = structuredClone(store.research.interim_result_json.chat_report_delivery)
    store.interruptNextCas()
    await expect(new WorkPlannerChatHandoffService(store.db).deliverForRun({ tenantId: 'tenant-a', runId: 'run-1' }))
      .rejects.toThrow('interrupted after receipt before broker CAS')
    expect(store.broker.status).toBe('executing')
    expect(store.research.interim_result_json.chat_report_delivery).toEqual(receipt)

    const recovered = await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' })
    expect(recovered).toEqual({ scanned: 1, delivered: 0, failed: 0 })
    expect(store.broker.status).toBe('partial')
    expect(store.broker.completed_at).toBeInstanceOf(Date)
    expect(store.broker.result_json).toEqual({ existing_result: true })
    expect(transition).toHaveBeenLastCalledWith(expect.objectContaining({
      tenantId: 'tenant-a', runId: 'broker-1', to: 'partial',
      from: ['created', 'planning', 'executing', 'waiting_for_provider', 'paginating'],
      metrics: { existing: true, terminal_workplanner_run_id: 'run-1' },
    }))
    await expect(new WorkPlannerChatHandoffService(store.db).deliverForRun({ tenantId: 'tenant-a', runId: 'run-1' }))
      .resolves.toMatchObject({ kind: 'already_delivered' })
    expect(transition).toHaveBeenCalledTimes(2) // interrupted attempt, then one successful CAS
    expect(await new WorkPlannerChatHandoffService(store.db).recoverReadyHandoffs({ tenantId: 'tenant-a' }))
      .toEqual({ scanned: 0, delivered: 0, failed: 0 })
    expect(finalize).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(store.queries.some(q => /insert into|update "evidence_research_run"|update "chat_/i.test(q.sql))).toBe(false)
    const scan = store.queries.find(q => q.sql.includes('from "workplanner_run" as "planner"'))!
    expect(scan.sql).toContain("'{chat_report_delivery,message_id}'")
    expect(scan.sql).toContain("'{chat_report,report_scope_revision}'")
    expect(scan.parameters).toContain('tenant-a')
  })

  it.each(['completed', 'partial', 'failed', 'timed_out'])('retains the existing %s planner terminal mapping', async status => {
    const store = closingReceiptDb(status)
    const transition = vi.spyOn(ToolBrokerRunService.prototype, 'transition')
    await new WorkPlannerChatHandoffService(store.db).deliverForRun({ tenantId: 'tenant-a', runId: 'run-1' })
    expect(store.broker.status).toBe(status)
    expect(transition).toHaveBeenCalledWith(expect.objectContaining({ to: status,
      ...(status === 'failed' || status === 'timed_out' ? { error: { code: `WORKPLANNER_${status.toUpperCase()}` } } : {}) }))
  })

  it.each([
    'foreign tenant', 'foreign broker', 'scope revision', 'receipt revision', 'missing receipt',
    'foreign message', 'message revision', 'message role', 'message session', 'message turn', 'planner cancellation', 'broker cancellation', 'research cancellation', 'child binding',
  ])('does not CAS an invalid or cancelled closing receipt: %s', async fault => {
    const store = closingReceiptDb()
    if (fault === 'foreign tenant') store.research.tenant_id = 'tenant-b'
    if (fault === 'foreign broker') store.research.tool_broker_run_id = 'other-broker'
    if (fault === 'scope revision') store.research.input_json._scope_revision = 1
    if (fault === 'receipt revision') store.research.interim_result_json.chat_report_delivery.report_revision = 1
    if (fault === 'missing receipt') delete store.research.interim_result_json.chat_report_delivery
    if (fault === 'foreign message') store.message.thread_id = 'other-thread'
    if (fault === 'message revision') store.message.message_params.research_report_revision = 1
    if (fault === 'message role') store.message.role = 'user'
    if (fault === 'message session') store.message.agent_session_id = 'other-session'
    if (fault === 'message turn') store.message.chat_turn_id = 'other-turn'
    if (fault === 'planner cancellation') store.planner.cancel_requested_at = new Date()
    if (fault === 'broker cancellation') store.broker.cancel_requested_at = new Date()
    if (fault === 'research cancellation') store.research.cancelled_at = new Date()
    if (fault === 'child binding') store.broker.execution_snapshot_json.child_binding = {}
    const transition = vi.spyOn(ToolBrokerRunService.prototype, 'transition')
    const result = await (new WorkPlannerChatHandoffService(store.db) as any).closeDeliveredResearchReport({
      tenantId: 'tenant-a', runId: 'run-1', researchId: 'research-1', brokerRunId: 'broker-1', report: store.report,
    })
    expect(result).toBe(false)
    expect(transition).not.toHaveBeenCalled()
    expect(store.broker.status).toBe('executing')
  })

  it('checks cancellation again under lock and never falls through into message delivery', async () => {
    const store = closingReceiptDb()
    store.cancelAtBrokerLock()
    const transition = vi.spyOn(ToolBrokerRunService.prototype, 'transition')
    const finalize = vi.spyOn(ChatTurnLifecycleService.prototype, 'finalizeBackgroundDependencyResult')
    await expect(new WorkPlannerChatHandoffService(store.db).deliverForRun({ tenantId: 'tenant-a', runId: 'run-1' }))
      .resolves.toMatchObject({ kind: 'not_ready' })
    expect(transition).not.toHaveBeenCalled()
    expect(finalize).not.toHaveBeenCalled()
  })
})
