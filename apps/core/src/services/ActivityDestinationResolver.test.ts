import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { ActivityDestinationResolver } from './ActivityDestinationResolver'

const privateChat = vi.hoisted(() => ({ readBinding: vi.fn() }))
vi.mock('./ProactivePrivacy', () => ({ readProactiveThreadBinding: privateChat.readBinding }))

type Row = Record<string, unknown>
type Predicate = (row: Row) => boolean

function expressionBuilder() {
  const expression = ((column: string, operator: string, expected: unknown): Predicate => {
    return (row) => {
      const actual = row[column]
      if (operator === '=') return actual === expected
      if (operator === '!=') return actual !== expected
      if (operator === 'is') return actual === expected
      if (operator === 'is not') return actual !== expected
      throw new Error(`Unsupported fake operator ${operator}`)
    }
  }) as ((column: string, operator: string, expected: unknown) => Predicate) & {
    or: (predicates: Predicate[]) => Predicate
  }
  expression.or = (predicates) => (row) => predicates.some((predicate) => predicate(row))
  return expression
}

class FakeSelectQuery {
  private readonly predicates: Predicate[] = []

  constructor(private readonly rows: Row[]) {}

  select() {
    return this
  }

  where(
    columnOrExpression: string | ((builder: ReturnType<typeof expressionBuilder>) => Predicate),
    operator?: string,
    expected?: unknown
  ) {
    if (typeof columnOrExpression === 'function') {
      this.predicates.push(columnOrExpression(expressionBuilder()))
    } else {
      this.predicates.push(expressionBuilder()(columnOrExpression, operator!, expected))
    }
    return this
  }

  async executeTakeFirst(): Promise<Row | undefined> {
    return this.rows.find((row) => this.predicates.every((predicate) => predicate(row)))
  }
}

function fakeDatabase(tables: Record<string, Row[]>): Kysely<Database> {
  return {
    selectFrom: (table: string) => new FakeSelectQuery(tables[table] ?? []),
  } as unknown as Kysely<Database>
}

const tenantId = '00000000-0000-4000-8000-000000000001'
const otherTenantId = '00000000-0000-4000-8000-000000000002'
const userId = '00000000-0000-4000-8000-000000000003'
const otherUserId = '00000000-0000-4000-8000-000000000004'

describe('ActivityDestinationResolver', () => {
  beforeEach(() => { privateChat.readBinding.mockReset(); privateChat.readBinding.mockResolvedValue(null) })

  it('does not turn a private Proactive activity into an ordinary chat destination', async () => {
    const id = '00000000-0000-4000-8000-000000000055'
    privateChat.readBinding.mockResolvedValue({ user_id: userId, value: { thread_id: id } })
    const resolver = new ActivityDestinationResolver(fakeDatabase({ chat_threads: [{
      id, tenant_id: tenantId, owner_user_id: userId, visibility: 'private', is_archived: false, title: 'Proactive',
    }] }))
    await expect(resolver.resolve({ tenantId, userId, objectType: 'chat_thread', objectId: id })).resolves.toBeNull()
    expect(privateChat.readBinding).toHaveBeenCalledWith(expect.anything(), tenantId, id)
  })
  it('resolves only a current tenant action-log approval with its real identity', async () => {
    const approvalId = '00000000-0000-4000-8000-000000000010'
    const resolver = new ActivityDestinationResolver(
      fakeDatabase({
        action_log: [
          {
            id: approvalId,
            tenant_id: tenantId,
            approval_state: 'pending',
            intent_json: { intent: 'task.create', payload: { title: 'Prepare launch brief' } },
          },
        ],
      })
    )

    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'approval', objectId: approvalId })
    ).resolves.toEqual({
      objectType: 'approval',
      objectId: approvalId,
      title: 'Prepare launch brief',
      href: `/approvals?approval=${approvalId}`,
    })
  })

  it('does not resolve completed, foreign-tenant, or legacy approval identities', async () => {
    const completedId = '00000000-0000-4000-8000-000000000011'
    const foreignId = '00000000-0000-4000-8000-000000000012'
    const resolver = new ActivityDestinationResolver(
      fakeDatabase({
        action_log: [
          {
            id: completedId,
            tenant_id: tenantId,
            approval_state: 'approved',
            intent_json: { intent: 'task.update' },
          },
          {
            id: foreignId,
            tenant_id: otherTenantId,
            approval_state: 'pending',
            intent_json: { intent: 'task.delete' },
          },
        ],
      })
    )

    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'approval', objectId: completedId })
    ).resolves.toBeNull()
    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'approval', objectId: foreignId })
    ).resolves.toBeNull()
    await expect(
      resolver.resolve({
        tenantId,
        userId,
        objectType: 'ai_approval_request' as never,
        objectId: completedId,
      })
    ).resolves.toBeNull()
  })

  it('filters deleted, missing, foreign, and private destinations through current state', async () => {
    const deletedTaskId = '00000000-0000-4000-8000-000000000020'
    const foreignTaskId = '00000000-0000-4000-8000-000000000021'
    const privateThreadId = '00000000-0000-4000-8000-000000000022'
    const visibleThreadId = '00000000-0000-4000-8000-000000000023'
    const resolver = new ActivityDestinationResolver(
      fakeDatabase({
        task: [
          {
            id: deletedTaskId,
            tenant_id: tenantId,
            title: 'Deleted task',
            deleted_at: new Date(),
          },
          {
            id: foreignTaskId,
            tenant_id: otherTenantId,
            title: 'Foreign task',
            deleted_at: null,
          },
        ],
        chat_threads: [
          {
            id: privateThreadId,
            tenant_id: tenantId,
            owner_user_id: otherUserId,
            visibility: 'private',
            is_archived: false,
            title: 'Private thread',
          },
          {
            id: visibleThreadId,
            tenant_id: tenantId,
            owner_user_id: otherUserId,
            visibility: 'tenant',
            is_archived: false,
            title: 'Shared thread',
          },
        ],
      })
    )

    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'task', objectId: deletedTaskId })
    ).resolves.toBeNull()
    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'task', objectId: foreignTaskId })
    ).resolves.toBeNull()
    await expect(
      resolver.resolve({
        tenantId,
        userId,
        objectType: 'task',
        objectId: '00000000-0000-4000-8000-000000000099',
      })
    ).resolves.toBeNull()
    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'chat_thread', objectId: privateThreadId })
    ).resolves.toBeNull()
    await expect(
      resolver.resolve({ tenantId, userId, objectType: 'chat_thread', objectId: visibleThreadId })
    ).resolves.toMatchObject({ objectId: visibleThreadId, title: 'Shared thread' })
  })
})
