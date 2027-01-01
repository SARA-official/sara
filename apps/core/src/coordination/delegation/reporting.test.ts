import { describe, expect, it } from 'vitest'

import {
  authorizeDelegatedRootTaskReportInTransaction,
  DELEGATED_ROOT_REPORTING_READY,
  parseDelegatedRootResultBindingMetadata,
} from './reporting'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const RESPONSE_OWNER_ID = '22222222-2222-4222-8222-222222222222'
const DELEGATE_ID = '33333333-3333-4333-8333-333333333333'
const PEER_ID = '44444444-4444-4444-8444-444444444444'
const PARENT_TASK_ID = '55555555-5555-4555-8555-555555555555'
const CHILD_TASK_ID = '66666666-6666-4666-8666-666666666666'

type QueryFilter = readonly [column: string, operator: string, value: unknown]

function fakeTransaction(input: {
  parentTask?: { id: string; assigned_agent_id: string | null }
  delegations?: readonly Record<string, unknown>[]
}) {
  const lockOrder: string[] = []
  const queryOrder: string[] = []
  const makeQuery = (table: string) => {
    queryOrder.push(table)
    const filters: QueryFilter[] = []
    const query: Record<string, (...args: any[]) => any> = {
      select: () => query,
      where: (column: string, operator: string, value: unknown) => {
        filters.push([column, operator, value])
        return query
      },
      forUpdate: () => {
        lockOrder.push(table)
        return query
      },
      forNoKeyUpdate: () => {
        lockOrder.push(table)
        return query
      },
      executeTakeFirst: async () => {
        if (table !== 'task') throw new Error(`Unexpected single-row query: ${table}`)
        const task = input.parentTask
        if (!task) return undefined
        return filters.every(([column, operator, value]) => {
          if (column === 'tenant_id') return operator === '=' && value === TENANT_ID
          if (column === 'id') return operator === '=' && value === task.id
          if (column === 'deleted_at') return operator === 'is' && value === null
          return false
        })
          ? task
          : undefined
      },
      execute: async () => {
        if (table !== 'agent_work_delegation') {
          throw new Error(`Unexpected collection query: ${table}`)
        }
        return (input.delegations ?? []).filter((row) =>
          filters.every(([column, operator, value]) => {
            if (column === 'tenant_id') return operator === '=' && row.tenant_id === value
            if (column === 'parent_work_type') {
              return operator === '=' && row.parent_work_type === value
            }
            if (column === 'parent_work_id') return operator === '=' && row.parent_work_id === value
            return false
          })
        )
      },
    }
    return query
  }

  return {
    db: { selectFrom: makeQuery } as never,
    lockOrder,
    queryOrder,
  }
}

function delegation(overrides: Record<string, unknown> = {}) {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    tenant_id: TENANT_ID,
    parent_work_type: 'task',
    parent_work_id: PARENT_TASK_ID,
    delegated_work_type: 'task',
    delegated_work_id: CHILD_TASK_ID,
    requester_employee_id: RESPONSE_OWNER_ID,
    response_owner_employee_id: RESPONSE_OWNER_ID,
    ...overrides,
  }
}

function parentTask(assignedAgentId: string | null = RESPONSE_OWNER_ID) {
  return { id: PARENT_TASK_ID, assigned_agent_id: assignedAgentId }
}

describe('delegated root Task final-result response-owner gate', () => {
  it('strictly parses the persisted v2 parent result binding envelope', () => {
    const envelope = {
      schema: 'sara.delegated-root-result-bindings.v2',
      tenant_id: TENANT_ID,
      parent_task_id: PARENT_TASK_ID,
      parent_session_id: '88888888-8888-4888-8888-888888888888',
      parent_run_id: '99999999-9999-4999-8999-999999999999',
      parent_step_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      parent_tool_call_id: 'tool-call-1',
      actor_employee_id: RESPONSE_OWNER_ID,
      expected_session_version: 7,
      run_lease_owner: 'worker-1',
      run_lease_generation: 3,
      child_results: [
        {
          delegation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          child_task_id: CHILD_TASK_ID,
          result_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          content_hash: 'a'.repeat(64),
        },
      ],
      subprocess_results: [
        {
          dispatch_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          result_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          content_hash: `sha256:${'b'.repeat(64)}`,
        },
      ],
    }

    expect(parseDelegatedRootResultBindingMetadata(envelope)).toEqual(envelope)
    expect(() =>
      parseDelegatedRootResultBindingMetadata({ ...envelope, unrecognized: true })
    ).toThrow()
    expect(() =>
      parseDelegatedRootResultBindingMetadata({
        ...envelope,
        subprocess_results: [{ ...envelope.subprocess_results[0], content_hash: 'b'.repeat(64) }],
      })
    ).toThrow()
  })

  it('attests reporting readiness after the existing Task result path invokes the gate', () => {
    expect(DELEGATED_ROOT_REPORTING_READY).toBe(true)
  })

  it('allows only the bound response owner and locks the parent before reading delegation rows', async () => {
    const tx = fakeTransaction({ parentTask: parentTask(), delegations: [delegation()] })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId: RESPONSE_OWNER_ID,
        subprocessId: null,
      })
    ).resolves.toBe('allowed')
    expect(tx.lockOrder).toEqual(['task'])
    expect(tx.queryOrder).toEqual(['task', 'agent_work_delegation'])
  })

  it.each([
    ['the responsible delegate', DELEGATE_ID],
    ['a peer employee', PEER_ID],
  ])('denies final reporting by %s', async (_label, actorEmployeeId) => {
    const tx = fakeTransaction({ parentTask: parentTask(), delegations: [delegation()] })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId,
        subprocessId: null,
      })
    ).rejects.toThrow('FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED')
  })

  it('denies subprocess output even when its employee identity matches the response owner', async () => {
    const tx = fakeTransaction({ parentTask: parentTask(), delegations: [delegation()] })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId: RESPONSE_OWNER_ID,
        subprocessId: '88888888-8888-4888-8888-888888888888',
      })
    ).rejects.toThrow('FINAL_OUTPUT_SUBPROCESS_PROHIBITED')
  })

  it('leaves a Task with no delegated children unchanged', async () => {
    const tx = fakeTransaction({ parentTask: parentTask(), delegations: [] })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId: PEER_ID,
        subprocessId: null,
      })
    ).resolves.toBe('not_delegated')
  })

  it.each([
    [
      'requester and response owner disagree',
      { requester_employee_id: DELEGATE_ID },
      RESPONSE_OWNER_ID,
    ],
    ['the root assignee and response owner disagree', {}, PEER_ID],
    [
      'a delegated Task points back to its root',
      { delegated_work_id: PARENT_TASK_ID },
      RESPONSE_OWNER_ID,
    ],
    [
      'a non-Task delegated work kind is present',
      { delegated_work_type: 'ai_chore' },
      RESPONSE_OWNER_ID,
    ],
  ])('fails closed when %s', async (_label, changes, assignedAgentId) => {
    const tx = fakeTransaction({
      parentTask: parentTask(assignedAgentId),
      delegations: [delegation(changes)],
    })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId: RESPONSE_OWNER_ID,
        subprocessId: null,
      })
    ).rejects.toThrow('DELEGATED_ROOT_REPORT_AUTHORITY_INVALID')
  })

  it('fails closed when delegated children disagree on their response owner', async () => {
    const tx = fakeTransaction({
      parentTask: parentTask(),
      delegations: [
        delegation(),
        delegation({
          id: '99999999-9999-4999-8999-999999999999',
          delegated_work_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          requester_employee_id: PEER_ID,
          response_owner_employee_id: PEER_ID,
        }),
      ],
    })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId: RESPONSE_OWNER_ID,
        subprocessId: null,
      })
    ).rejects.toThrow('DELEGATED_ROOT_REPORT_AUTHORITY_INVALID')
  })

  it('rejects a missing or deleted parent Task instead of treating it as an ordinary task', async () => {
    const tx = fakeTransaction({ delegations: [] })

    await expect(
      authorizeDelegatedRootTaskReportInTransaction({
        db: tx.db,
        tenantId: TENANT_ID,
        taskId: PARENT_TASK_ID,
        actorEmployeeId: RESPONSE_OWNER_ID,
        subprocessId: null,
      })
    ).rejects.toThrow('DELEGATED_ROOT_REPORT_TASK_NOT_FOUND')
  })
})
