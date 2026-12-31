import { describe, expect, it, vi } from 'vitest'
import {
  isTerminalChatSessionState,
  resetTerminalChatSessionForNextRun,
  terminalChatSessionResetPatch,
} from './ChatSessionRecoveryService'

function updateDb(returning: unknown) {
  const executeTakeFirst = vi.fn(async () => returning)
  const chain: Record<string, any> = {}
  chain.set = vi.fn(() => chain)
  chain.where = vi.fn(() => chain)
  chain.returningAll = vi.fn(() => chain)
  chain.executeTakeFirst = executeTakeFirst
  return {
    db: { updateTable: vi.fn(() => chain) } as any,
    chain,
    executeTakeFirst,
  }
}

describe('ChatSessionRecoveryService', () => {
  it('recognizes failed, cancelled, escalated, and recovered-timeout states', () => {
    expect(isTerminalChatSessionState({ status: 'failed', decision_state: null })).toBe(true)
    expect(isTerminalChatSessionState({ status: 'cancelled', decision_state: null })).toBe(true)
    expect(isTerminalChatSessionState({ status: 'escalated', decision_state: null })).toBe(true)
    expect(
      isTerminalChatSessionState({ status: 'idle', decision_state: 'stale_progress_timeout' })
    ).toBe(true)
    expect(isTerminalChatSessionState({ status: 'idle', decision_state: 'done_candidate' })).toBe(
      false
    )
  })

  it.each(['failed', 'escalated'])('keeps a live owner in a %s session and resets only its finished pointer', async (status) => {
    const session = { id: 'session-1', status, decision_state: null, active_run_id: 'run-1' }
    const reset = updateDb({ ...session, active_run_id: null, status: 'active' })
    let finished = false
    const select: any = {
      select: vi.fn(() => select), where: vi.fn(() => select),
      executeTakeFirst: vi.fn(async () => ({ finished_at: finished ? new Date() : null })),
    }
    const background: any = { select: () => background, where: () => background, executeTakeFirst: vi.fn(async () => undefined) }
    const db = { ...reset.db, selectFrom: vi.fn((table) => table === 'chat_turn' ? background : select) }
    await expect(resetTerminalChatSessionForNextRun({ db: db as any, tenantId: 'tenant-1', session })).resolves.toBe(session)
    expect(reset.db.updateTable).not.toHaveBeenCalled()
    finished = true
    await expect(resetTerminalChatSessionForNextRun({ db: db as any, tenantId: 'tenant-1', session }))
      .resolves.toMatchObject({ status: 'active', active_run_id: null })
    expect(reset.chain.where).toHaveBeenCalledWith('active_run_id', '=', 'run-1')
    expect(reset.chain.where).toHaveBeenCalledWith('status', '=', status)
  })

  it('builds the complete fresh-run reset patch', () => {
    const now = new Date('2026-07-11T12:00:00.000Z')
    expect(terminalChatSessionResetPatch(now)).toEqual({
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      lock_status: 'idle',
      active_run_id: null,
      lock_acquired_at: null,
      lock_expires_at: null,
      next_recheck_at: null,
      failure_fingerprint: null,
      consecutive_failures: 0,
      last_forced_yield_reason: null,
      last_action_log_id: null,
      last_prompt_hash: null,
      updated_at: now,
    })
  })

  it('resets a terminal session and leaves an active session untouched', async () => {
    const terminal = {
      id: 'session-1',
      status: 'failed',
      decision_state: 'worker_failed',
      last_task_snapshot_at: null,
    }
    const updated = { ...terminal, status: 'active', decision_state: null }
    const reset = updateDb(updated)
    await expect(
      resetTerminalChatSessionForNextRun({
        db: reset.db,
        tenantId: 'tenant-1',
        session: terminal,
      })
    ).resolves.toEqual(updated)
    expect(reset.db.updateTable).toHaveBeenCalledWith('agent_session')
    expect(reset.chain.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-1')
    expect(reset.chain.where).toHaveBeenCalledWith('id', '=', 'session-1')

    const activeDb = updateDb(null)
    const active = { ...terminal, status: 'active', decision_state: null }
    await expect(
      resetTerminalChatSessionForNextRun({
        db: activeDb.db,
        tenantId: 'tenant-1',
        session: active,
      })
    ).resolves.toBe(active)
    expect(activeDb.db.updateTable).not.toHaveBeenCalled()
  })
})
