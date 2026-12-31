import { describe, expect, it } from 'vitest'
import {
  evaluateIf,
  evaluateSwitchKey,
  nonExecutedNodeOutcome,
  resolveNextNode,
  type CompiledNode,
} from './WorkflowRuntimeService'

const emptyState = { vars: {}, last_result: null }

describe('WorkflowRuntimeService branch helpers', () => {
  it('resolves if_else using booleans, status aliases, and vars', () => {
    const node: CompiledNode = {
      type: 'if_else',
      config: { expr: 'last.status.success' },
      true: 'n_true',
      false: 'n_false',
    }

    expect(resolveNextNode(node, { vars: {}, last_result: { status: 'success' } as any })).toBe(
      'n_true'
    )
    expect(resolveNextNode(node, { vars: {}, last_result: { status: 'failed' } as any })).toBe(
      'n_false'
    )

    const varsNode: CompiledNode = {
      type: 'if_else',
      config: { expr: 'can_proceed' },
      true: 'ok',
      false: 'stop',
    }
    expect(resolveNextNode(varsNode, { vars: { can_proceed: true }, last_result: null })).toBe('ok')
    expect(resolveNextNode(varsNode, { vars: { can_proceed: 0 }, last_result: null })).toBe('stop')

    expect(evaluateIf({ expr: 'yes' }, emptyState)).toBe(true)
    expect(evaluateIf({ expr: 'no' }, emptyState)).toBe(false)
  })

  it('resolves switch deterministically with explicit key and default fallback', () => {
    const node: CompiledNode = {
      type: 'switch',
      config: { expr: 'routing' },
      cases: {
        high: 'n_high',
        default: 'n_default',
      },
    }

    expect(resolveNextNode(node, { vars: { routing: 'high' }, last_result: null })).toBe('n_high')
    expect(resolveNextNode(node, { vars: { routing: 'unknown' }, last_result: null })).toBe(
      'n_default'
    )
    expect(evaluateSwitchKey({ expr: 'literal' }, emptyState)).toBe('literal')
  })

  it('uses plain next pointer for non-branch nodes', () => {
    const node: CompiledNode = {
      type: 'tool.call',
      config: { tool_key: 'tasks.create' },
      next: 'n_after',
    }

    expect(resolveNextNode(node, emptyState)).toBe('n_after')
  })
})

describe('WorkflowRuntimeService nodes without an executor branch', () => {
  it('passes traversal nodes through as skipped', () => {
    for (const type of ['trigger.event', 'filter.conditions', 'gate.approval', 'if_else', 'stop']) {
      expect(nonExecutedNodeOutcome(type, 'n_1')).toEqual({
        status: 'skipped',
        note: 'non-executable traversal node',
        error: null,
      })
    }
  })

  it('fails an action node the runtime cannot execute instead of skipping it', () => {
    for (const type of ['agent.delegate', 'verify.basic', 'learn.candidate', 'unknown.action']) {
      const outcome = nonExecutedNodeOutcome(type, 'n_7')
      expect(outcome.status).toBe('failed')
      expect(outcome.error).toEqual({
        code: 'WORKFLOW_NODE_UNSUPPORTED',
        message: expect.stringContaining(`"${type}"`),
        node_id: 'n_7',
      })
    }
  })
})

describe('Scheduled routine settings', () => {
  it('derives test provenance before the explicitly stored class and never invents a limit', async () => {
    const { routineSettings } = await import('../AutomationService')
    expect(routineSettings('acceptance', { routine_class: 'waechter' }).routine_class).toBe('test')
    expect(routineSettings(null, { test_actor: 'lane:kern-q' }).routine_class).toBe('test')
    expect(routineSettings(null, { routine_class: 'waechter', routine_daily_limit: 2 }))
      .toEqual({ routine_class: 'waechter', routine_daily_limit: 2 })
    expect(routineSettings(null, {})).toEqual({ routine_class: 'routine', routine_daily_limit: null })
  })

  it('excludes schedules owned by a different user or tenant', async () => {
    const { listOwnedScheduledRoutines } = await import('../read-adapters/RoutineReadAdapter')
    const row = { trigger: { trigger_type: 'schedule', cadence: { kind: 'hourly' } },
      created_by: 'owner', tenant_id: 'tenant', routine_class: 'waechter', routine_daily_limit: 2 }
    const list = async () => [row, { ...row, created_by: 'other' }, { ...row, tenant_id: 'other' }] as never
    expect(await listOwnedScheduledRoutines({ list }, 'tenant', 'owner')).toEqual([row])
  })

  it('refuses a settings change when the locked owner lookup misses', async () => {
    const { routineService } = await import('./RoutineService')
    const filters: Record<string, string> = {}
    const trx = {
      isTransaction: true,
      selectFrom(table: string) {
        const query = {
          innerJoin: () => query, select: () => query, forNoKeyUpdate: () => query,
          where(column: string, _op: string, value: string) {
            if (table === 'automation') filters[column] = value
            return query
          },
          executeTakeFirst: async () => undefined,
        }
        return query
      },
    }
    await expect(routineService.save('tenant', 'other', { routine_class: 'waechter', routine_daily_limit: 2 },
      'routine', trx as never, { ownerForm: true })).rejects.toMatchObject({ statusCode: 404 })
    expect(filters).toEqual({ id: 'routine', tenant_id: 'tenant', created_by: 'other' })
  })
})
