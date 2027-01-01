import { randomUUID } from 'node:crypto'

import type { Transaction } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import {
  supersedeTerminalSubprocessTimerWakeCauses,
  withSessionWakeCause,
} from './SessionWakeInbox'

const tenantId = randomUUID()
const sessionId = randomUUID()
const runId = randomUUID()
const dispatchId = randomUUID()
const now = new Date('2026-09-30T12:00:00.000Z')

function row(eventType: string, reason: string, availableAt: Date) {
  const id = randomUUID()
  return {
    id,
    event_type: eventType,
    event_payload: withSessionWakeCause(
      {},
      {
        causeId: id,
        tenantId,
        sessionId,
        sourceRunId: runId,
        reason,
        availableAt,
      }
    ),
    created_at: new Date('2026-09-30T11:00:00.000Z'),
  }
}

function transactionFixture(
  input: {
    sourceType?: string
    hasResult?: boolean
    rows?: ReturnType<typeof row>[]
  } = {}
) {
  const rows = input.rows ?? []
  const processed: string[] = []
  const db = {
    selectFrom: vi.fn((table: string) => {
      const query: Record<string, unknown> = {}
      query.select = vi.fn(() => query)
      query.where = vi.fn(() => query)
      query.orderBy = vi.fn(() => query)
      query.forUpdate = vi.fn(() => query)
      query.forNoKeyUpdate = query.forUpdate
      query.executeTakeFirst = vi.fn(async () => {
        if (table === 'agent_session')
          return {
            id: sessionId,
            active_run_id: runId,
            source_entity_type: input.sourceType ?? 'agent_subprocess_dispatch',
            source_entity_id: dispatchId,
          }
        if (table === 'agent_subprocess_result')
          return input.hasResult === false ? undefined : { id: randomUUID() }
        if (table === 'agent_session_run') return { finished_at: now }
        return undefined
      })
      query.execute = vi.fn(async () => (table === 'agent_session_pending_event' ? rows : []))
      return query
    }),
    updateTable: vi.fn(() => {
      const query: Record<string, unknown> = {}
      query.set = vi.fn(() => query)
      query.where = vi.fn((column: string, _operator: string, value: string) => {
        if (column === 'id') processed.push(value)
        return query
      })
      query.returning = vi.fn(() => query)
      query.executeTakeFirst = vi.fn(async () => ({ id: processed.at(-1) }))
      return query
    }),
  } as unknown as Transaction<Database>
  return { db, processed }
}

describe('terminal research child timer supersession', () => {
  it('supersedes due and future recheck timers, but retains other wake causes', async () => {
    const due = row('session.timer_wake', 'timer.recheck', new Date('2026-09-30T11:55:00Z'))
    const future = row('session.timer_wake', 'timer.recheck', new Date('2026-09-30T12:05:00Z'))
    const human = row('task.human_comment', 'human.comment', new Date('2026-09-30T11:58:00Z'))
    const { db, processed } = transactionFixture({ rows: [due, future, human] })
    const result = await supersedeTerminalSubprocessTimerWakeCauses({
      db,
      tenantId,
      sessionId,
      terminalRunId: runId,
      supersededAt: now,
    })
    expect(result).toEqual([due.id, future.id])
    expect(processed).toEqual([due.id, future.id])
  })

  it('requires a research dispatch session and its committed result', async () => {
    const foreignSource = transactionFixture({ sourceType: 'task' })
    await expect(
      supersedeTerminalSubprocessTimerWakeCauses({
        db: foreignSource.db,
        tenantId,
        sessionId,
        terminalRunId: runId,
      })
    ).rejects.toThrow('session fence')
    const missingResult = transactionFixture({ hasResult: false })
    await expect(
      supersedeTerminalSubprocessTimerWakeCauses({
        db: missingResult.db,
        tenantId,
        sessionId,
        terminalRunId: runId,
      })
    ).rejects.toThrow('requires a result')
  })
})
