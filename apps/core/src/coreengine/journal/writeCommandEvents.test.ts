import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedCoreContext } from '../types'

const state = vi.hoisted(() => ({ database: null as unknown }))
vi.mock('../../config/database', () => ({ getDatabase: () => state.database }))

import { writeCoreCommandEvents } from './writeCommandEvents'
import { coreAuditEventValues, writeCoreAuditEvent } from './writeAudit'
import { coreTimelineEventValues, writeCoreTimelineEvent } from './writeTimeline'

const context = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  hat_id: '22222222-2222-4222-8222-222222222222',
  actor: { type: 'user', id: '33333333-3333-4333-8333-333333333333' },
} as ResolvedCoreContext
const input = {
  timeline: {
    context,
    source: 'ui' as const,
    trace_id: '44444444-4444-4444-8444-444444444444',
    action_log_id: '55555555-5555-4555-8555-555555555555',
    intent: 'tasks.move_status',
    gate: 'instant' as const,
    execution_status: 'executed' as const,
    mutation_count: 1,
  },
  audit: {
    context,
    source: 'ui' as const,
    trace_id: '44444444-4444-4444-8444-444444444444',
    action_log_id: '55555555-5555-4555-8555-555555555555',
    status: 'success' as const,
  },
}

function fakeDatabase(execute: (query: CompiledQuery) => Promise<unknown>) {
  class Driver extends DummyDriver {
    async acquireConnection() {
      return {
        executeQuery: async (query: CompiledQuery) => {
          await execute(query)
          return { rows: [] }
        },
        async *streamQuery() { throw new Error('Streaming is not used') },
      }
    }
  }
  return new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Driver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

// Kysely's compiled INSERT nodes retain column/value pairing without parsing SQL.
function insertedRows(query: CompiledQuery) {
  const root = query.query as any
  const nodes = root.with
    ? root.with.expressions.map((expression: any) => expression.expression)
    : [root]
  return nodes.map((node: any) => ({
    table: node.into.table.identifier.name,
    values: Object.fromEntries(node.columns.map((column: any, index: number) => [
      column.column.name,
      node.values.values[0].values[index]?.kind === 'ValueNode'
        ? node.values.values[0].values[index].value
        : node.values.values[0].values[index],
    ])),
  })) as Array<{ table: string; values: Record<string, unknown> }>
}

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined) })
afterEach(async () => {
  await (state.database as Kysely<unknown>).destroy()
  vi.restoreAllMocks()
})

describe('Core command event journal tail', () => {
  it('awaits one parameterized statement with both original payloads and no ActionLog mutation', async () => {
    const execute = vi.fn(async (_query: CompiledQuery) => undefined)
    state.database = fakeDatabase(execute)
    await writeCoreCommandEvents(input)
    expect(execute).toHaveBeenCalledOnce()
    const query = execute.mock.calls[0][0]
    expect(query.sql).toContain('with "command_timeline" as (insert into "timeline_event"')
    expect(query.sql).toContain('"command_audit" as (insert into "audit_activity"')
    expect(query.sql).not.toContain('insert into "action_log"')
    expect(query.sql).not.toContain(context.tenant_id)
    const [timeline, audit] = insertedRows(query)
    const identity = { id: timeline.values.id as string, createdAt: timeline.values.created_at as Date }
    expect(timeline.values).toEqual(coreTimelineEventValues(input.timeline, identity))
    expect(audit.values).toEqual(coreAuditEventValues(input.audit, {
      id: audit.values.id as string, createdAt: identity.createdAt,
    }))
    expect(console.warn).not.toHaveBeenCalled()

    execute.mockClear()
    await Promise.all([
      writeCoreTimelineEvent(input.timeline),
      writeCoreAuditEvent(input.audit),
    ])
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('retains the valid independent timeline write when an audit constraint rejects the batch', async () => {
    const persisted: Array<Record<string, unknown>> = []
    const queries: CompiledQuery[] = []
    state.database = fakeDatabase(async (query) => {
      queries.push(query)
      const rows = insertedRows(query)
      if (rows.some((row) => row.table === 'audit_activity')) throw new Error('audit constraint')
      persisted.push(rows[0].values)
    })
    await expect(writeCoreCommandEvents(input)).resolves.toBeUndefined()
    expect(queries).toHaveLength(3)
    expect(persisted).toEqual([insertedRows(queries[0])[0].values])
    expect(console.warn).toHaveBeenCalledWith(
      '[CoreEngine] Failed to journal audit activity', expect.anything()
    )
  })

  it('reuses UUIDs and the audit partition key after an unknown commit, without duplicate rows', async () => {
    const persisted = new Map<string, Record<string, unknown>>()
    const queries: CompiledQuery[] = []
    state.database = fakeDatabase(async (query) => {
      queries.push(query)
      const rows = insertedRows(query)
      for (const row of rows) {
        const key = `${row.table}:${row.values.id}:${(row.values.created_at as Date).toISOString()}`
        if (persisted.has(key)) {
          expect(query.sql).toContain(row.table === 'audit_activity'
            ? 'on conflict ("created_at", "id") do nothing'
            : 'on conflict ("id") do nothing')
        } else persisted.set(key, row.values)
      }
      if (queries.length === 1) throw new Error('commit acknowledgement lost')
    })
    await writeCoreCommandEvents(input)
    expect(queries).toHaveLength(3)
    expect(persisted.size).toBe(2)
    const [timeline, audit] = insertedRows(queries[0])
    expect(insertedRows(queries[1])[0]).toEqual(timeline)
    expect(insertedRows(queries[2])[0]).toEqual(audit)
  })
})
