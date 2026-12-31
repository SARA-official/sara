import { describe, expect, it, vi } from 'vitest'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'

const input = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  threadId: '22222222-2222-4222-8222-222222222222',
  userMessageId: '33333333-3333-4333-8333-333333333333',
  requestedByUserId: '44444444-4444-4444-8444-444444444444',
  agentId: '55555555-5555-4555-8555-555555555555',
  agentLoopVersion: 'canonical',
  agentSessionId: '66666666-6666-4666-8666-666666666666',
  enginePreset: 'auto' as const,
}

type Failure = { code: string; at: 'turn' | 'event' }
function fixture(failures: Failure[] = [], existing?: Record<string, unknown>) {
  let committedTurn: any = existing
  let committedEvents: any[] = []
  const attempts: Array<{ tx: any; operations: string[]; filters: unknown[][]; lockTargets: unknown[][];
    conflictColumns: unknown[]; inserted: any[]; outcome?: string }> = []
  const makeTransaction = (failure?: Failure) => {
    let turn = committedTurn
    const events = [...committedEvents]
    const attempt = { tx: null as any, operations: [] as string[], filters: [] as unknown[][],
      lockTargets: [] as unknown[][], conflictColumns: [] as unknown[], inserted: [] as any[], outcome: undefined as string | undefined }
    const fail = (at: Failure['at']) => {
      if (failure?.at === at) throw Object.assign(new Error(`PG ${failure.code}`), { code: failure.code })
    }
    const tx: any = {
      isTransaction: true,
      selectFrom(table: string) {
        const query: any = {
          innerJoin: () => query,
          select: () => query,
          selectAll: () => query,
          where: (...args: unknown[]) => { attempt.filters.push(args); return query },
          forKeyShare: (...targets: unknown[]) => { attempt.lockTargets.push(targets); return query },
          executeTakeFirst: async () => {
            if (table.startsWith('chat_messages')) {
              attempt.operations.push('source_lock')
              return { id: input.userMessageId, thread_id: input.threadId }
            }
            attempt.operations.push('read_existing_turn')
            return turn
          },
          executeTakeFirstOrThrow: async () => {
            attempt.operations.push('source_lock')
            return { id: input.userMessageId, thread_id: input.threadId }
          },
        }
        return query
      },
      insertInto(table: string) {
        let values: any
        const query: any = {
          values: (value: any) => { values = value; return query },
          onConflict: (configure: (builder: any) => unknown) => {
            const conflict: any = { columns: (columns: unknown[]) => {
              attempt.conflictColumns.push(columns); return conflict
            }, doNothing: () => conflict }
            configure(conflict)
            return query
          },
          returningAll: () => query,
          executeTakeFirst: async () => {
            attempt.operations.push('turn_insert'); attempt.inserted.push(values); fail('turn')
            if (turn) return undefined
            turn = { ...values }
            return turn
          },
          execute: async () => {
            expect(table).toBe('agent_session_pending_event')
            attempt.operations.push('event_insert'); fail('event'); events.push(values)
            return []
          },
        }
        return query
      },
    }
    attempt.tx = tx
    attempts.push(attempt)
    return { tx, attempt, commit: () => { committedTurn = turn; committedEvents = events } }
  }
  const execute = vi.fn(async (work: (tx: any) => Promise<unknown>) => {
    const current = makeTransaction(failures[attempts.length])
    try {
      const result = await work(current.tx)
      current.commit(); current.attempt.outcome = 'commit'
      return result
    } catch (error) { current.attempt.outcome = 'rollback'; throw error }
  })
  const db: any = { isTransaction: false, transaction: vi.fn(() => ({ execute })) }
  const service = new ChatTurnLifecycleService(db, null, { register: vi.fn() } as never, null, false)
  return { service, db, attempts, makeTransaction, turn: () => committedTurn, events: () => committedEvents }
}

describe('Chat turn admission owns the complete deadlock retry boundary', () => {
  it('rolls back the whole failed transaction and retries the same message once, with one turn/event', async () => {
    const f = fixture([{ code: '40P01', at: 'event' }])
    const result = await f.service.createOrGet(input)
    expect(f.attempts.map(attempt => attempt.outcome)).toEqual(['rollback', 'commit'])
    expect(f.attempts[0].tx).not.toBe(f.attempts[1].tx)
    for (const attempt of f.attempts) {
      expect(attempt.operations).toEqual(['source_lock', 'turn_insert', 'event_insert'])
      expect(attempt.inserted[0]).toMatchObject({ tenant_id: input.tenantId, user_message_id: input.userMessageId })
      expect(attempt.conflictColumns).toEqual([['tenant_id', 'user_message_id']])
      expect(attempt.lockTargets).toEqual([['chat_messages']])
      expect(attempt.filters).toContainEqual(['chat_threads.tenant_id', '=', input.tenantId])
      expect(attempt.filters).toContainEqual(['chat_messages.thread_id', '=', input.threadId])
    }
    expect(f.turn()).toBe(result)
    expect(f.events()).toHaveLength(1)
    expect(f.events()[0]).toMatchObject({ tenant_id: input.tenantId,
      dedupe_key: `chat:user_message:${input.threadId}:${input.userMessageId}`,
      event_payload: { chat_turn_id: result.id, chat_engine_preset: 'auto' } })
  })

  it('stops after three deadlocks and leaves no partial turn/event', async () => {
    const f = fixture(Array.from({ length: 3 }, () => ({ code: '40P01', at: 'event' } as Failure)))
    await expect(f.service.createOrGet(input)).rejects.toMatchObject({ code: '40P01' })
    expect(f.attempts).toHaveLength(3)
    expect(f.attempts.every(attempt => attempt.outcome === 'rollback')).toBe(true)
    expect(f.turn()).toBeUndefined(); expect(f.events()).toEqual([])
  })

  it('does not retry a different SQLSTATE', async () => {
    const f = fixture([{ code: '40001', at: 'turn' }])
    await expect(f.service.createOrGet(input)).rejects.toMatchObject({ code: '40001' })
    expect(f.attempts).toHaveLength(1)
    expect(f.turn()).toBeUndefined(); expect(f.events()).toEqual([])
  })

  it('propagates a supplied transaction deadlock to its owner without opening or retrying a root transaction', async () => {
    const f = fixture()
    const supplied = f.makeTransaction({ code: '40P01', at: 'turn' })
    await expect(f.service.createOrGet(input, supplied.tx)).rejects.toMatchObject({ code: '40P01' })
    expect(f.db.transaction).not.toHaveBeenCalled()
    expect(f.attempts).toHaveLength(1)
    expect(f.events()).toEqual([])
  })

  it('preserves the identical existing turn and does not replace its model/preset event', async () => {
    const existing = { id: 'existing-turn', tenant_id: input.tenantId, thread_id: input.threadId,
      user_message_id: input.userMessageId, status: 'completed', final_message_id: 'already-visible-answer' }
    const f = fixture([], existing)
    expect(await f.service.createOrGet({ ...input, enginePreset: 'deep', model: 'new-choice' })).toBe(existing)
    expect(f.events()).toEqual([])
    expect(f.attempts[0].operations).toEqual(['source_lock', 'turn_insert', 'read_existing_turn'])
  })
})


it('persists an acceptance surface once and keeps it unchanged on idempotent replay', async () => {
  const f = fixture()
  await f.service.createOrGet({ ...input, runOrigin: 'acceptance', testActor: 'lane:acceptance-547', chatToolSurface: 'two_rail' })
  await f.service.createOrGet({ ...input, runOrigin: 'acceptance', testActor: 'lane:acceptance-547', chatToolSurface: 'classic' })
  expect(f.events()).toHaveLength(1)
  expect(f.events()[0].event_payload).toMatchObject({ run_origin: 'acceptance',
    test_actor: 'lane:acceptance-547', chat_tool_surface: 'two_rail', chat_turn_id: f.turn().id })
})
