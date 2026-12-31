import { describe, expect, it, vi } from 'vitest'

import { OperationError } from '../../../../utils/errors'
import { resolveCompanySetupTaskContext } from './companySetupReadContext'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const taskId = '44444444-4444-4444-8444-444444444444'
const companyId = '55555555-5555-4555-8555-555555555555'
const sessionId = '66666666-6666-4666-8666-666666666666'
const runId = '77777777-7777-4777-8777-777777777777'
const creatorUserId = userId

function executorContext(db: unknown, overrides: Record<string, unknown> = {}) {
  return {
    db,
    parsed: { data: {} },
    input: {
      tenantId,
      agentId,
      userId,
      toolName: 'company_setup_apply_findings',
      payload: {},
      runtime: { sessionId, runId, stepId: 'step-1' },
      ...overrides,
    },
  } as any
}

function setupDb(options: {
  session?: Record<string, unknown> | null
  task?: Record<string, unknown> | null
  result?: Record<string, unknown> | null
}) {
  const tables: string[] = []
  const whereCalls: Array<{ table: string; column: unknown; operator: string; value: unknown }> = []
  const rows: Record<string, Record<string, unknown> | null | undefined> = {
    'agent_session as session': options.session,
    'agent_session_run as run': { id: runId },
    'task as task': options.task,
    'task_result as result': options.result,
  }

  const db = {
    selectFrom: vi.fn((table: string) => {
      tables.push(table)
      const builder: any = {
        innerJoin: () => builder,
        leftJoin: () => builder,
        select: () => builder,
        where: (column: unknown, operator: string, value: unknown) => {
          whereCalls.push({ table, column, operator, value })
          return builder
        },
        orderBy: () => builder,
        limit: () => builder,
        executeTakeFirst: async () => rows[table] ?? undefined,
      }
      return builder
    }),
  }
  return { db, tables, whereCalls }
}

function validRows() {
  return {
    session: {
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: taskId,
      agent_id: agentId,
      active_run_id: runId,
      run_id: runId,
    },
    task: {
      id: taskId,
      company_id: companyId,
      assigned_agent_id: agentId,
      creator_user_id: creatorUserId,
    },
    result: {
      metadata_json: {
        schema: 'company_setup_run.v1',
        company_id: companyId,
        started_by_user_id: creatorUserId,
      },
    },
  }
}

describe('resolveCompanySetupTaskContext', () => {
  it('returns null without a runtime and does not query for an ordinary non-runtime tool', async () => {
    const fixture = setupDb({})

    await expect(
      resolveCompanySetupTaskContext(executorContext(fixture.db, { runtime: null }))
    ).resolves.toBeNull()
    expect(fixture.db.selectFrom).not.toHaveBeenCalled()
  })

  it('returns null for a verified non-task session', async () => {
    const fixture = setupDb({
      session: {
        session_type: 'chat',
        source_entity_type: 'chat_thread',
        source_entity_id: 'thread-1',
        agent_id: agentId,
        active_run_id: runId,
        run_id: runId,
      },
    })

    await expect(resolveCompanySetupTaskContext(executorContext(fixture.db))).resolves.toBeNull()
    expect(fixture.tables).toEqual(['agent_session as session'])
  })

  it('returns null for an assigned ordinary Task with no Setup marker', async () => {
    const rows = validRows()
    const fixture = setupDb({ session: rows.session, task: rows.task, result: null })

    await expect(resolveCompanySetupTaskContext(executorContext(fixture.db))).resolves.toBeNull()
    expect(fixture.tables).toEqual([
      'agent_session as session',
      'task as task',
      'task_result as result',
    ])
    expect(fixture.whereCalls).toContainEqual({
      table: 'task as task',
      column: 'task.tenant_id',
      operator: '=',
      value: tenantId,
    })
  })

  it('does not impose active-run authority on an ordinary Task without a Setup marker', async () => {
    const rows = validRows()
    const fixture = setupDb({
      session: { ...rows.session, active_run_id: '88888888-8888-4888-8888-888888888888' },
      task: rows.task,
      result: null,
    })

    await expect(resolveCompanySetupTaskContext(executorContext(fixture.db))).resolves.toBeNull()
    expect(fixture.tables).toEqual([
      'agent_session as session',
      'task as task',
      'task_result as result',
    ])
  })

  it('returns the verified server binding and actor context for a Setup Task', async () => {
    const rows = validRows()
    const fixture = setupDb({ session: rows.session, task: rows.task, result: rows.result })

    await expect(resolveCompanySetupTaskContext(executorContext(fixture.db))).resolves.toEqual({
      taskId,
      companyId,
      creatorUserId,
      sessionId,
      runId,
      actorContext: {
        traceId: 'step-1',
        actorType: 'ai_employee',
        actorId: agentId,
        principalUserId: userId,
        source: 'company_setup_agent_tool',
        tenantId,
      },
    })
    expect(fixture.whereCalls).toContainEqual({
      table: 'agent_session as session',
      column: 'session.tenant_id',
      operator: '=',
      value: tenantId,
    })
    expect(fixture.whereCalls).toContainEqual({
      table: 'task as task',
      column: 'task.id',
      operator: '=',
      value: taskId,
    })
  })

  it.each([
    ['replaced active run', { session: { active_run_id: '88888888-8888-4888-8888-888888888888' } }],
    ['foreign session agent', { session: { agent_id: '99999999-9999-4999-8999-999999999999' } }],
    [
      'foreign assigned agent',
      { task: { assigned_agent_id: '99999999-9999-4999-8999-999999999999' } },
    ],
    ['company metadata mismatch', { result: { metadata_json: { company_id: 'other' } } }],
    ['creator metadata mismatch', { result: { metadata_json: { started_by_user_id: 'other' } } }],
  ])('refuses a Setup binding with %s', async (_name, overrides) => {
    const rows = validRows()
    const fixture = setupDb({
      session: { ...rows.session, ...(overrides.session ?? {}) },
      task: { ...rows.task, ...(overrides.task ?? {}) },
      result: {
        ...rows.result,
        ...(overrides.result ?? {}),
      },
    })

    await expect(resolveCompanySetupTaskContext(executorContext(fixture.db))).rejects.toMatchObject(
      {
        code: 'FORBIDDEN',
      } satisfies Partial<OperationError>
    )
  })
})
