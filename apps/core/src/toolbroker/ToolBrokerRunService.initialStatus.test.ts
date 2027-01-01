import { describe, expect, it } from 'vitest'
import { ToolBrokerRunService } from './ToolBrokerRunService'

/** An insert that records the row it was given and answers with it. */
function insertRecordingDb() {
  const inserted: Record<string, unknown>[] = []
  const selected: any = {
    select: () => selected,
    where: () => selected,
    executeTakeFirst: async () => undefined,
  }
  const insert: any = {
    values: (row: Record<string, unknown>) => {
      inserted.push(row)
      return insert
    },
    onConflict: () => insert,
    returningAll: () => insert,
    executeTakeFirst: async () => inserted.at(-1),
  }
  return {
    db: { selectFrom: () => selected, insertInto: () => insert } as never,
    inserted,
  }
}

const baseInput = {
  tenantId: 'tenant-1',
  requestedBy: 'user-1',
  idempotencyKey: 'idem-1',
  surface: 'chat' as const,
  capabilityId: 'workspace.read',
  capabilityVersion: '2.0.0',
  normalizedSchemaVersion: 'v1',
  intent: { entity: 'email_message' },
}

describe('ToolBrokerRunService create initial status', () => {
  it('creates a run in `created` by default', async () => {
    // Several broker services read `status === "created"` to tell a fresh run from an idempotency
    // replay. The default must not move under them.
    const { db, inserted } = insertRecordingDb()
    await new ToolBrokerRunService(db).create(baseInput)

    expect(inserted.at(-1)).toMatchObject({ status: 'created' })
    expect(inserted.at(-1)!.started_at).toBeNull()
  })

  it('creates a run directly in `planning` when the caller asks, and stamps started_at', async () => {
    // The transition this replaces also stamped started_at; folding it into the insert has to keep
    // both halves or the run row loses when it began.
    const { db, inserted } = insertRecordingDb()
    await new ToolBrokerRunService(db).create({
      ...baseInput,
      initialStatus: 'planning',
      initialStatusMessage: 'Resolving the internal capability.',
    })

    const row = inserted.at(-1)!
    expect(row).toMatchObject({
      status: 'planning',
      status_message: 'Resolving the internal capability.',
    })
    expect(row.started_at).toBeInstanceOf(Date)
  })

  it('does not reload provenance supplied by a warm caller while locking the FK parents', async () => {
    const { db, inserted, selections } = parentLockRecordingDb()
    await new ToolBrokerRunService(db).create({
      ...baseInput, agentSessionId: 'session-1', agentSessionRunId: 'run-1',
      agentRunProvenance: { ingress_environment: 'dev', ingress_release_sha: 'abc',
        last_worker_environment: 'dev', last_worker_release_sha: 'abc' },
    })
    expect(selections.filter(read => read.table === 'agent_session_run')).toEqual([
      { table: 'agent_session_run', columns: ['session_id'] },
    ])
    expect(inserted.at(-1)).toMatchObject({ ingress_environment: 'dev', ingress_release_sha: 'abc' })
  })

  it('uses the locked run read for provenance when the caller supplies none', async () => {
    const { db, inserted, selections } = parentLockRecordingDb()
    await new ToolBrokerRunService(db).create({
      ...baseInput, agentSessionId: 'session-1', agentSessionRunId: 'run-1',
    })
    expect(selections.filter(read => read.table === 'agent_session_run')).toEqual([
      { table: 'agent_session_run', columns: ['session_id', 'ingress_environment', 'ingress_release_sha',
        'last_worker_environment', 'last_worker_release_sha'] },
    ])
    expect(inserted.at(-1)).toMatchObject({ ingress_environment: 'demo', ingress_release_sha: 'release-1' })
  })
})

/**
 * The insert-or-conflict fake: `conflicted` decides whether the `ON CONFLICT DO NOTHING ...
 * RETURNING` insert answers with a row, which is exactly the distinction `createOrReplay` reports.
 */
function conflictAwareDb(options: { conflicted: boolean; existingRow?: Record<string, unknown> }) {
  const selected: any = {
    select: () => selected,
    selectAll: () => selected,
    where: () => selected,
    executeTakeFirst: async () => undefined,
    executeTakeFirstOrThrow: async () => options.existingRow ?? {},
  }
  const insert: any = {
    values: (row: Record<string, unknown>) => {
      insert.row = { id: 'fresh-run', ...row }
      return insert
    },
    onConflict: () => insert,
    returningAll: () => insert,
    executeTakeFirst: async () => (options.conflicted ? undefined : insert.row),
  }
  return { selectFrom: () => selected, insertInto: () => insert } as never
}

describe('ToolBrokerRunService createOrReplay freshness', () => {
  it('reports `fresh` when the insert produced the row, whatever status it was born in', async () => {
    // The status is NOT the signal. A caller that asks to be born in `planning` is still fresh, and
    // reading the status instead is what made every internal read collide with its own row.
    const service = new ToolBrokerRunService(conflictAwareDb({ conflicted: false }))

    const { run, fresh } = await service.createOrReplay({
      ...baseInput,
      initialStatus: 'planning',
    })

    expect(fresh).toBe(true)
    expect(run).toMatchObject({ id: 'fresh-run', status: 'planning' })
  })

  it('reports not fresh when the idempotency key was taken, and answers with that row', async () => {
    const existingRow = { id: 'sibling-run', status: 'planning' }
    const service = new ToolBrokerRunService(conflictAwareDb({ conflicted: true, existingRow }))

    const { run, fresh } = await service.createOrReplay({
      ...baseInput,
      initialStatus: 'planning',
    })

    expect(fresh).toBe(false)
    expect(run).toBe(existingRow)
  })

  it('replays a headless collision only for the exact stored server run lineage', async () => {
    const existingRow = {
      id: 'sibling-run',
      status: 'planning',
      requested_by: null,
      execution_snapshot_json: {
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'planner-run-1',
        },
      },
    }
    const service = new ToolBrokerRunService(conflictAwareDb({ conflicted: true, existingRow }))

    await expect(
      service.createOrReplay({
        ...baseInput,
        requestedBy: null,
        serverRunLineage: { kind: 'workplanner_run', runId: 'planner-run-1' },
      })
    ).resolves.toEqual({ run: existingRow, fresh: false })
  })

  it('fails closed on a headless collision with missing or foreign lineage', async () => {
    const existingRow = {
      id: 'sibling-run',
      status: 'planning',
      requested_by: null,
      execution_snapshot_json: {
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'planner-run-1',
        },
      },
    }

    for (const serverRunLineage of [
      null,
      { kind: 'workplanner_run' as const, runId: 'planner-run-2' },
      { kind: 'evaluation_run' as const, runId: 'planner-run-1' },
    ]) {
      const service = new ToolBrokerRunService(conflictAwareDb({ conflicted: true, existingRow }))
      await expect(
        service.createOrReplay({ ...baseInput, requestedBy: null, serverRunLineage })
      ).rejects.toThrow('same server run lineage')
    }
  })

  it('keeps `create` answering with the row alone, for every caller that never asked', async () => {
    const service = new ToolBrokerRunService(conflictAwareDb({ conflicted: false }))

    await expect(service.create(baseInput)).resolves.toMatchObject({
      id: 'fresh-run',
      status: 'created',
    })
  })
})


function parentLockRecordingDb(options: {
  isTransaction?: boolean; session?: Record<string, unknown> | null; run?: Record<string, unknown> | null
} = {}) {
  const events: string[] = []
  const inserted: Record<string, unknown>[] = []
  const selections: Array<{ table: string; columns: unknown }> = []
  const predicates: Array<{ table: string; column: string; value: unknown }> = []
  const run = options.run === undefined ? { session_id: 'session-1', ingress_environment: 'demo',
    ingress_release_sha: 'release-1', last_worker_environment: 'demo', last_worker_release_sha: 'release-1' } : options.run
  let transactions = 0
  const db: any = {
    isTransaction: options.isTransaction ?? true,
    selectFrom: (table: string) => {
      const query: any = {
        select: (columns: unknown) => { selections.push({ table, columns }); return query },
        where: (column: string, _op: unknown, value: unknown) => { predicates.push({ table, column, value }); return query },
        forUpdate: () => { events.push(`lock:${table}`); return query },
        forNoKeyUpdate: () => { events.push(`lock:${table}`); return query },
        executeTakeFirst: async () => {
          events.push(`read:${table}`)
          return table === 'agent_session' ? options.session === undefined ? { id: 'session-1' } : options.session : run
        },
      }
      return query
    },
    insertInto: () => {
      const query: any = {
        values: (row: Record<string, unknown>) => { inserted.push(row); return query },
        onConflict: () => query, returningAll: () => query,
        executeTakeFirst: async () => { events.push('insert:tool_broker_run'); return inserted.at(-1) },
      }
      return query
    },
    updateTable: () => {
      const query: any = { set: () => query, where: () => query, returning: () => query,
        executeTakeFirst: async () => { events.push('update:tool_broker_run'); return { id: 'broker-1' } } }
      return query
    },
    transaction: () => ({ execute: async (work: (trx: any) => unknown) => {
      transactions += 1
      if (db.isTransaction) throw new Error('nested transaction')
      events.push('begin')
      const result = await work({ ...db, isTransaction: true })
      events.push('commit')
      return result
    } }),
  }
  return { db, inserted, events, selections, predicates, transactions: () => transactions }
}

describe('ToolBrokerRunService FK parent lock order', () => {
  it('locks Session then Run and inserts in one transaction without changing tenant filters', async () => {
    const state = parentLockRecordingDb({ isTransaction: false })
    await new ToolBrokerRunService(state.db).create({ ...baseInput,
      agentSessionId: 'session-1', agentSessionRunId: 'run-1' })
    expect(state.events).toEqual(['begin', 'lock:agent_session', 'read:agent_session',
      'lock:agent_session_run', 'read:agent_session_run', 'insert:tool_broker_run', 'commit'])
    expect(state.transactions()).toBe(1)
    for (const table of ['agent_session', 'agent_session_run']) {
      expect(state.predicates).toContainEqual({ table, column: 'tenant_id', value: baseInput.tenantId })
    }
  })

  it('reuses an outer transaction and derives a missing session without first locking Run', async () => {
    const state = parentLockRecordingDb()
    await new ToolBrokerRunService(state.db).create({ ...baseInput, agentSessionRunId: 'run-1' })
    expect(state.transactions()).toBe(0)
    expect(state.events).toEqual(['read:agent_session_run', 'lock:agent_session', 'read:agent_session',
      'lock:agent_session_run', 'read:agent_session_run', 'insert:tool_broker_run'])
    expect(state.predicates.filter(p => p.table === 'agent_session_run' && p.column === 'tenant_id'))
      .toHaveLength(2)
    expect(state.inserted[0]).toMatchObject({ agent_session_id: null, agent_session_run_id: 'run-1' })
  })

  it('locks only Session when no agent run is supplied', async () => {
    const state = parentLockRecordingDb()
    await new ToolBrokerRunService(state.db).create({ ...baseInput, agentSessionId: 'session-1' })
    expect(state.events).toEqual(['lock:agent_session', 'read:agent_session', 'insert:tool_broker_run'])
  })

  it.each([
    { session: null },
    { run: null },
    { run: { session_id: 'different-session' } },
  ])('does not insert when the tenant-scoped parents are unavailable or inconsistent: %j', async overrides => {
    const state = parentLockRecordingDb(overrides)
    await expect(new ToolBrokerRunService(state.db).create({ ...baseInput,
      agentSessionId: 'session-1', agentSessionRunId: 'run-1' })).rejects.toThrow(/unavailable|does not match/)
    expect(state.inserted).toEqual([])
  })

  it('takes the same Session then Run order before attaching agent lineage', async () => {
    const state = parentLockRecordingDb({ isTransaction: false })
    await expect(new ToolBrokerRunService(state.db).attachAgentSessionRun({ tenantId: baseInput.tenantId,
      runId: 'broker-1', agentSessionId: 'session-1', agentSessionRunId: 'run-1' })).resolves.toBe(true)
    expect(state.events).toEqual(['begin', 'lock:agent_session', 'read:agent_session',
      'lock:agent_session_run', 'read:agent_session_run', 'update:tool_broker_run', 'commit'])
  })
})
