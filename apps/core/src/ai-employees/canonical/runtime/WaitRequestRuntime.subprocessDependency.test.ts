import { describe, expect, it } from 'vitest'

import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { inspectSubprocessDependency } from './WaitRequestRuntime'
import type { WaitRequest } from './WaitRequestService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const sessionId = '10000000-0000-4000-8000-000000000001'
const runId = '20000000-0000-4000-8000-000000000001'
const dispatchId = '30000000-0000-4000-8000-000000000001'
const childId = '40000000-0000-4000-8000-000000000001'
const resultId = '50000000-0000-4000-8000-000000000001'

function wait(overrides: Partial<WaitRequest> = {}): WaitRequest {
  return {
    tenantId,
    sessionId,
    runId,
    payload: {},
    createdAt: new Date('2026-09-30T05:48:17.852Z'),
    ...overrides,
  } as WaitRequest
}

function database(input: {
  dispatch?: { id: string; child_session_id: string }
  result?: { id: string; terminal_status: string }
}) {
  const queries: Array<{
    table: string
    where: Array<[string, string, unknown]>
    context: ReturnType<typeof getDatabaseTenantContext>
  }> = []
  const db = {
    selectFrom(table: string) {
      const query = {
        table,
        where: [] as Array<[string, string, unknown]>,
        context: null as ReturnType<typeof getDatabaseTenantContext>,
      }
      const builder = {
        select: () => builder,
        where: (column: string, operator: string, value: unknown) => {
          query.where.push([column, operator, value])
          return builder
        },
        executeTakeFirst: async () => {
          query.context = getDatabaseTenantContext()
          queries.push(query)
          return table === 'agent_subprocess_dispatch' ? input.dispatch : input.result
        },
      }
      return builder
    },
  }
  return { db: db as any, queries }
}

const delivered = {
  dispatch: { id: dispatchId, child_session_id: childId },
  result: { id: resultId, terminal_status: 'deadline_exceeded' },
}

describe('subprocess-bound dependency wait', () => {
  it('wakes only the structured dispatch in the same tenant, session and run', async () => {
    const { db, queries } = database(delivered)
    await expect(
      inspectSubprocessDependency(db, wait({ payload: { dependency_subprocess_id: dispatchId } }))
    ).resolves.toEqual({
      outcome: 'subprocess_result_available',
      subprocess_id: dispatchId,
      result_id: resultId,
      subprocess_status: 'deadline_exceeded',
    })
    expect(queries).toHaveLength(2)
    expect(queries[0].where).toContainEqual(['tenant_id', '=', tenantId])
    expect(queries[0].where).toContainEqual(['id', '=', dispatchId])
    expect(queries[0].where).toContainEqual(['parent_session_id', '=', sessionId])
    expect(queries[0].where).toContainEqual(['parent_run_id', '=', runId])
    expect(queries[0].where).toContainEqual([
      'created_at',
      '<=',
      new Date('2026-09-30T05:48:17.852Z'),
    ])
    expect(queries[1].where).toContainEqual(['subprocess_id', '=', dispatchId])
    expect(queries[1].where).toContainEqual(['outbox_state', '=', 'delivered'])
    // A fast child may deliver before its parent persists the wait.
    expect(queries[1].where.some(([column]) => column === 'delivered_at')).toBe(false)
    for (const query of queries) {
      expect(query.context).toMatchObject({
        tenantId,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      })
    }
  })

  it('recovers the stored legacy wait only when its exact dispatch and child IDs match', async () => {
    const { db } = database(delivered)
    await expect(
      inspectSubprocessDependency(
        db,
        wait({
          payload: {
            reason: `Waiting for the spawned Research subprocess (dispatch ${dispatchId}, child session ${childId}) to complete.`,
          },
        })
      )
    ).resolves.toMatchObject({ subprocess_id: dispatchId, result_id: resultId })

    const mismatchedChild = database({
      ...delivered,
      dispatch: { id: dispatchId, child_session_id: 'another-child' },
    })
    await expect(
      inspectSubprocessDependency(
        mismatchedChild.db,
        wait({ payload: { reason: `dispatch ${dispatchId}, child session ${childId}` } })
      )
    ).resolves.toBeNull()
    expect(mismatchedChild.queries).toHaveLength(1)
  })

  it('keeps unbound, ambiguous, missing-run and undelivered waits parked', async () => {
    for (const candidateWait of [
      wait(),
      wait({ runId: null, payload: { dependency_subprocess_id: dispatchId } }),
      wait({ payload: { reason: `dispatch ${dispatchId}` } }),
      wait({
        payload: {
          reason: `dispatch ${dispatchId}, child session ${childId}; dispatch ${dispatchId}, child session ${childId}`,
        },
      }),
    ]) {
      const candidate = database(delivered)
      await expect(inspectSubprocessDependency(candidate.db, candidateWait)).resolves.toBeNull()
      expect(candidate.queries).toHaveLength(0)
    }

    const absent = database({ result: delivered.result })
    await expect(
      inspectSubprocessDependency(
        absent.db,
        wait({ payload: { dependency_subprocess_id: dispatchId } })
      )
    ).resolves.toBeNull()
    expect(absent.queries).toHaveLength(1)

    const undelivered = database({ dispatch: delivered.dispatch })
    await expect(
      inspectSubprocessDependency(
        undelivered.db,
        wait({ payload: { dependency_subprocess_id: dispatchId } })
      )
    ).resolves.toBeNull()
    expect(undelivered.queries).toHaveLength(2)
  })
})
