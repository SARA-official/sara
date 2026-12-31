import { describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'

import {
  ToolBrokerSessionService,
  buildBoundedToolBrokerSessionJson,
  MAX_TOOL_BROKER_SESSION_JSON_BYTES,
  toolBrokerSessionCandidateMatches,
  toolBrokerSessionJsonBytes,
  applyDeferredToolBrokerSessionMutation,
  type DeferredToolBrokerSessionMutation,
} from './ToolBrokerSessionService'

it('replays stored session bookkeeping only inside the transaction of its caller', async () => {
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: { connect: vi.fn(), end: async () => {} } as any }) })
  const mutation: DeferredToolBrokerSessionMutation = { kind: 'attach', eventId: 'event-1', tenantId: 'tenant-1',
    sessionId: 'session-1', brokerRunId: 'broker-1', agentSessionRunId: 'agent-run-1', occurredAt: '2026-10-29T00:00:00.000Z' }
  await expect(applyDeferredToolBrokerSessionMutation(db, mutation)).rejects.toThrow('caller transaction')
})

describe('ToolBrokerSessionService persistence contracts', () => {
  it('enforces one absolute combined JSON budget and redacts credentials', () => {
    const payload = buildBoundedToolBrokerSessionJson({
      capabilityRefs: Array.from({ length: 100 }, (_, index) => ({
        id: `capability-${index}`,
        version: '1.0.0',
        provider: 'generic',
        description: 'c'.repeat(2_000),
      })),
      state: {
        record_refs: Array.from({ length: 1_000 }, (_, index) => `record:${index}`),
        api_key: 'must-not-persist',
        detail: 's'.repeat(100_000),
      },
      summary: { text: 'summary'.repeat(30_000) },
      sourceRefs: Array.from({ length: 100 }, (_, index) => ({
        ref: `source:${index}`,
        authorization: 'Bearer must-not-persist',
        detail: 'r'.repeat(2_000),
      })),
    })

    const serialized = JSON.stringify(payload)
    expect(toolBrokerSessionJsonBytes(payload)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_SESSION_JSON_BYTES
    )
    expect(serialized).not.toContain('must-not-persist')
  })

  it('reuses a Task read session only for the exact session, run and human principal', () => {
    const scope = { agentSessionId: 'task-session', agentSessionRunId: 'task-run', requestedBy: 'human' }
    const candidate = { agent_session_id: 'task-session', state_json: {
      read_run_scope: { agent_session_run_id: 'task-run', requested_by: 'human' } } }
    expect(toolBrokerSessionCandidateMatches({ candidate, ...scope })).toBe(true)
    for (const change of [{ agent_session_id: null }, { agent_session_id: 'other-session' },
      { state_json: {} }, { state_json: { read_run_scope: { agent_session_run_id: 'old-run', requested_by: 'human' } } },
      { state_json: { read_run_scope: { agent_session_run_id: 'task-run', requested_by: 'other-human' } } }]) {
      expect(toolBrokerSessionCandidateMatches({ candidate: { ...candidate, ...change }, ...scope })).toBe(false)
    }
  })

  it('refuses incomplete run-bound session creation before any DB effect', async () => {
    const db = { selectFrom: vi.fn() }
    await expect(new ToolBrokerSessionService(db as any).startOrReuse({ tenantId: 'tenant',
      agentSessionId: 'task-session', agentSessionRunId: 'task-run', goal: 'read' })).rejects.toThrow('human principal')
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('treats the origin turn as provenance and reuses the same compatible chat session', () => {
    const candidate = {
      agent_session_id: 'agent-session-1',
      origin_chat_turn_id: 'older-turn',
      capability_graph_snapshot_id: 'snapshot-1',
      capability_refs_json: [
        {
          id: 'moco.invoice.latest_n',
          version: '1.0.0',
          provider: 'moco',
          connection_id: 'connection-1',
        },
      ],
    }

    expect(
      toolBrokerSessionCandidateMatches({
        candidate,
        agentSessionId: 'agent-session-1',
        capabilityGraphSnapshotId: 'snapshot-1',
        capabilityRefs: candidate.capability_refs_json,
      })
    ).toBe(true)
    expect(
      toolBrokerSessionCandidateMatches({
        candidate,
        agentSessionId: 'different-agent-session',
        capabilityGraphSnapshotId: 'snapshot-1',
        capabilityRefs: candidate.capability_refs_json,
      })
    ).toBe(false)
  })
})


it('batches activation and its event in one awaited tenant/status-guarded statement', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const calls: Array<{ sql: string; parameters: unknown[] }> = []
  const row = { id: 'session-1', status: 'active' }
  const client = { release() {}, async query(statement: string, parameters: unknown[]) {
    calls.push({ sql: statement, parameters })
    await gate
    return { rows: [row], command: 'SELECT', rowCount: 1 }
  } }
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
    connect: async () => client, end: async () => {},
  } as any }) })
  let returned = false
  const pending = new ToolBrokerSessionService(db).markBrokerRunActive({
    tenantId: 'tenant-1', sessionId: 'session-1', brokerRunId: 'run-1',
  }).then(result => { returned = true; return result })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(returned).toBe(false)
  expect(calls).toHaveLength(1)
  expect(calls[0].sql).toContain('with "updated_session" as (update "tool_broker_session"')
  expect(calls[0].sql).toContain('"status" in (')
  expect(calls[0].sql).toContain('insert into "tool_broker_session_event"')
  expect(calls[0].sql).toContain('from "updated_session"')
  expect(calls[0].parameters).toEqual(expect.arrayContaining(['tenant-1', 'session-1', 'active', 'idle', 'compacted', 'broker.run.started']))
  release()
  expect(await pending).toEqual(row)
  await db.destroy()
})

const isolatedUrl = process.env.SARA_BROKER_SESSION_SQL_URL
it.skipIf(!isolatedUrl)('replays deferred session bookkeeping with atomic dedupe, fresh lineage, and newer-turn preservation on isolated PostgreSQL', async () => {
  const url = new URL(isolatedUrl!)
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_/)
  const pool = new Pool({ connectionString: isolatedUrl, max: 1 })
  const client = await pool.connect()
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
    connect: async () => ({ query: client.query.bind(client), release() {} }), end: async () => {},
  } as any }) })
  const tenant = '10000000-0000-4000-8000-000000000001'
  const otherTenant = '10000000-0000-4000-8000-000000000002'
  const session = '20000000-0000-4000-8000-000000000001'
  const agentSession = '20000000-0000-4000-8000-000000000002'
  const agentRun = '30000000-0000-4000-8000-000000000001'
  const newerRun = '30000000-0000-4000-8000-000000000002'
  const broker = '40000000-0000-4000-8000-000000000001'
  const newerBroker = '40000000-0000-4000-8000-000000000002'
  // What the worker line before 22.12.2026 stores and the recovery replays.
  const lineage = { tenantId: tenant, sessionId: session, brokerRunId: broker, agentSessionRunId: agentRun }
  const intents: DeferredToolBrokerSessionMutation[] = [
    { ...lineage, kind: 'active', eventId: '50000000-0000-4000-8000-000000000001', occurredAt: '2026-10-29T00:00:01.000Z' },
    { ...lineage, kind: 'attach', eventId: '50000000-0000-4000-8000-000000000002', occurredAt: '2026-10-29T00:00:02.000Z',
      recordRefs: ['old-ref'], summary: { title: 'original summary' }, sourceRefs: [{ ref: 'old-source', provider: 'mail' }],
      statePatch: { matched: { provider: 'old-provider' },
        record_source_bindings: { 'old-ref': { source_id: 'old-source', original_ref: 'native-old' } },
        record_sources: { 'old-source': { provider: 'mail' } } } },
  ]
  const count = async () => Number((await client.query('SELECT count(*) AS n FROM tool_broker_session_event')).rows[0].n)
  const row = async () => (await client.query('SELECT * FROM tool_broker_session WHERE id=$1', [session])).rows[0]
  const apply = (items: readonly DeferredToolBrokerSessionMutation[]) => db.transaction().execute(async trx => {
    for (const intent of items) await applyDeferredToolBrokerSessionMutation(trx, intent)
  })
  try {
    await client.query(`CREATE TEMP TABLE tool_broker_session (
      id uuid PRIMARY KEY, tenant_id uuid NOT NULL, agent_session_id uuid, status text NOT NULL,
      last_broker_run_id uuid, expires_at timestamptz, closed_at timestamptz, updated_at timestamptz,
      state_json jsonb DEFAULT '{}', capability_refs_json jsonb DEFAULT '[]',
      summary_json jsonb DEFAULT '{}', source_refs_json jsonb DEFAULT '[]');
      CREATE TEMP TABLE agent_session_run (id uuid PRIMARY KEY, tenant_id uuid, session_id uuid, started_at timestamptz);
      CREATE TEMP TABLE tool_broker_run (id uuid PRIMARY KEY, tenant_id uuid, tool_broker_session_id uuid, agent_session_run_id uuid);
      CREATE TEMP TABLE tool_broker_session_event (
      id uuid PRIMARY KEY, tenant_id uuid NOT NULL, session_id uuid NOT NULL,
      broker_run_id uuid, agent_session_run_id uuid, event_type text NOT NULL,
      safe_payload_json jsonb, created_at timestamptz)`)
    await client.query('INSERT INTO tool_broker_session(id,tenant_id,agent_session_id,status,expires_at,state_json) VALUES ($1,$2,$3,$4,$5,$6)',
      [session, tenant, agentSession, 'idle', '2026-10-30T00:00:00Z', { retained: true, record_refs: ['prior'] }])
    await client.query('INSERT INTO agent_session_run VALUES ($1,$2,$3,$4),($5,$2,$3,$6)',
      [agentRun, tenant, agentSession, '2026-10-29T00:00:00Z', newerRun, '2026-10-28T23:00:00Z'])
    await client.query('INSERT INTO tool_broker_run VALUES ($1,$2,$3,$4),($5,$2,$3,$6)',
      [broker, tenant, session, agentRun, newerBroker, newerRun])
    await expect(apply([{ ...intents[0]!, tenantId: otherTenant }])).rejects.toThrow('lineage is unavailable')
    await expect(apply([{ ...intents[1]!, agentSessionRunId: newerRun }])).rejects.toThrow('lineage is unavailable')
    await expect(db.transaction().execute(async trx => {
      await applyDeferredToolBrokerSessionMutation(trx, intents[0])
      throw new Error('rollback before ACK')
    })).rejects.toThrow('rollback before ACK')
    expect(await count()).toBe(0)
    expect((await row()).last_broker_run_id).toBeNull()
    await apply(intents)
    expect(await count()).toBe(2)
    expect(await row()).toMatchObject({ status: 'idle', last_broker_run_id: broker,
      state_json: { retained: true, record_refs: ['prior', 'old-ref'] } })
    // JSONB may reorder all object keys between the durable INSERT and lost-ACK replay.
    const reordered = JSON.parse(JSON.stringify(intents, (key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value)) as DeferredToolBrokerSessionMutation[]
    await apply(reordered)
    expect(await count()).toBe(2)
    const dates = (await client.query('SELECT created_at FROM tool_broker_session_event ORDER BY created_at')).rows
      .map(event => new Date(event.created_at).toISOString())
    expect(dates).toEqual(intents.map(intent => intent.occurredAt).sort())
    await expect(apply([{ ...intents[1], statePatch: { replaced: true } }])).rejects.toThrow('identity conflict')
    expect(await count()).toBe(2)
    // A delayed older turn cannot replace the next turn's matched/summary/last-run authority.
    await client.query('TRUNCATE tool_broker_session_event')
    await client.query('UPDATE agent_session_run SET started_at=$1 WHERE id=$2', ['2026-10-29T01:00:00Z', newerRun])
    await client.query('UPDATE tool_broker_session SET status=$1,last_broker_run_id=$2,state_json=$3,summary_json=$4',
      ['active', broker, { matched: { provider: 'new-provider' }, record_refs: ['new-ref'],
        record_source_bindings: { 'old-ref': { source_id: 'new-authority' } } }, { title: 'new summary' }])
    await apply(intents)
    const retained = await row()
    expect(retained).toMatchObject({ status: 'active', last_broker_run_id: broker,
      summary_json: { title: 'new summary' }, state_json: { matched: { provider: 'new-provider' },
        record_source_bindings: { 'old-ref': { source_id: 'new-authority' } } } })
    expect(retained.state_json.record_refs).toEqual(['new-ref', 'old-ref'])
    expect(retained.state_json.record_sources).toHaveProperty('old-source')
    await client.query('TRUNCATE tool_broker_session_event')
    await client.query("UPDATE tool_broker_session SET status='closed',closed_at=now()")
    await apply(intents)
    expect(await row()).toMatchObject({ status: 'closed', last_broker_run_id: broker })
    expect(await count()).toBe(2)
  } finally {
    await db.destroy()
    client.release()
    await pool.end()
  }
})

it.skipIf(!isolatedUrl)('executes the session CTEs on isolated PostgreSQL with allow/deny and atomic event durability', async () => {
  const url = new URL(isolatedUrl!)
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_/)
  const pool = new Pool({ connectionString: isolatedUrl, max: 1 })
  const client = await pool.connect()
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
    connect: async () => ({ query: client.query.bind(client), release() {} }), end: async () => {},
  } as any }) })
  const service = new ToolBrokerSessionService(db)
  const tenant = '10000000-0000-4000-8000-000000000001'
  const other = '10000000-0000-4000-8000-000000000002'
  const session = '20000000-0000-4000-8000-000000000001'
  const run = '30000000-0000-4000-8000-000000000001'
  const input = { tenantId: tenant, sessionId: session, brokerRunId: run }
  try {
    await client.query(`CREATE TEMP TABLE tool_broker_session (
      id uuid PRIMARY KEY, tenant_id uuid NOT NULL, status text NOT NULL,
      last_broker_run_id uuid, expires_at timestamptz, closed_at timestamptz, updated_at timestamptz,
      state_json jsonb DEFAULT '{}', capability_refs_json jsonb DEFAULT '[]',
      summary_json jsonb DEFAULT '{}', source_refs_json jsonb DEFAULT '[]');
      CREATE TEMP TABLE tool_broker_session_event (
      id uuid PRIMARY KEY, tenant_id uuid NOT NULL, session_id uuid NOT NULL,
      broker_run_id uuid, agent_session_run_id uuid, event_type text NOT NULL,
      safe_payload_json jsonb, created_at timestamptz)`)
    await client.query('INSERT INTO tool_broker_session(id,tenant_id,status,state_json) VALUES ($1,$2,$3,$4)',
      [session, tenant, 'idle', { retained: true, record_refs: ['existing'] }])
    for (const status of ['idle', 'active', 'compacted']) {
      await client.query('UPDATE tool_broker_session SET status=$1', [status])
      expect(await service.markBrokerRunActive(input)).toMatchObject({ id: session, status: 'active' })
    }
    const count = async () => Number((await client.query('SELECT count(*) AS n FROM tool_broker_session_event')).rows[0].n)
    expect(await count()).toBe(3)
    await client.query("UPDATE tool_broker_session SET status='closed'")
    await expect(service.markBrokerRunActive(input)).rejects.toThrow('unavailable')
    await client.query("UPDATE tool_broker_session SET status='idle'")
    await expect(service.markBrokerRunActive({ ...input, tenantId: other })).rejects.toThrow('unavailable')
    await expect(service.markBrokerRunActive({ ...input, sessionId: run })).rejects.toThrow('unavailable')
    expect(await count()).toBe(3)
    // attachBrokerRun retains its original tenant/id guard and full existing merge semantics.
    const attached = await service.attachBrokerRun({ ...input, recordRefs: ['new'],
      statePatch: { added: true }, summary: { title: 'completed', api_key: 'must-not-persist' } })
    expect(attached).toMatchObject({ status: 'idle', state_json: {
      retained: true, added: true, record_refs: ['existing', 'new'],
    } })
    expect(await count()).toBe(4)
    expect(JSON.stringify((await client.query('SELECT * FROM tool_broker_session_event')).rows)).not.toContain('must-not-persist')
    await expect(service.attachBrokerRun({ ...input, tenantId: other })).rejects.toThrow('not found')
    expect(await count()).toBe(4)
    // An event failure rejects and rolls back its paired activation; no partial success escapes.
    await client.query(`ALTER TABLE tool_broker_session_event ADD CONSTRAINT reject_start
      CHECK (event_type <> 'broker.run.started') NOT VALID`)
    await expect(service.markBrokerRunActive(input)).rejects.toThrow()
    expect((await client.query('SELECT status FROM tool_broker_session')).rows[0].status).toBe('idle')
    expect(await count()).toBe(4)
  } finally {
    await db.destroy()
    client.release()
    await pool.end()
  }
})

it.each(['pool', 'connection', 'transaction'] as const)(
  'attaches with one available checkout, preserving %s ownership and awaiting its event statement', async owner => {
    let acquired = 0, released = 0, busy = false
    let releaseWrite!: () => void, writeStarted!: () => void
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve })
    const started = new Promise<void>(resolve => { writeStarted = resolve })
    const calls: Array<{ sql: string; parameters: unknown[] }> = []
    const current = { state_json: { retained: true, record_refs: ['existing'] },
      capability_refs_json: [], source_refs_json: [] }
    const result = { id: 'session-1', status: 'idle', state_json: { retained: true, added: true } }
    const client = { release() { busy = false; released++ }, async query(statement: string, parameters: unknown[] = []) {
      calls.push({ sql: statement, parameters })
      if (statement.startsWith('with ')) { writeStarted(); await writeGate; return { rows: [result], command: 'SELECT', rowCount: 1 } }
      return { rows: statement.startsWith('select ') ? [current] : [], command: 'SELECT', rowCount: 1 }
    } }
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
      connect: async () => { if (busy) throw new Error('second checkout while only slot is held'); busy = true; acquired++; return client },
      end: async () => {},
    } as any }) })
    const attach = (handle: Kysely<any>) => new ToolBrokerSessionService(handle).attachBrokerRun({
      tenantId: 'tenant-1', sessionId: 'session-1', brokerRunId: 'run-1',
      statePatch: { added: true }, recordRefs: ['new'],
    })
    let returned = false
    const pending = (owner === 'transaction' ? db.transaction().execute(attach)
      : owner === 'connection' ? db.connection().execute(attach) : attach(db))
      .then(value => { returned = true; return value })
    await started
    expect(acquired).toBe(1)
    expect(released).toBe(0)
    expect(returned).toBe(false)
    const statements = calls.filter(call => /^(select |with )/.test(call.sql))
    expect(statements).toHaveLength(2)
    expect(statements[0].sql).toContain('where "tenant_id" = $1 and "id" = $2')
    expect(statements[0].parameters).toEqual(['tenant-1', 'session-1'])
    expect(statements[1].sql).toContain('"session_event" as (insert into "tool_broker_session_event"')
    expect(statements[1].parameters).toEqual(expect.arrayContaining(['tenant-1', 'session-1', 'run-1', 'broker.read.completed']))
    const state = statements[1].parameters.find(value => typeof value === 'string' && value.includes('"record_refs"'))
    expect(JSON.parse(state as string)).toMatchObject({ retained: true, added: true, record_refs: ['existing', 'new'] })
    releaseWrite()
    expect(await pending).toEqual(result)
    expect(released).toBe(1)
    expect(calls.filter(call => call.sql === 'begin')).toHaveLength(owner === 'transaction' ? 1 : 0)
    await db.destroy()
  }
)

it('releases the owned attach checkout on lookup denial and write failure', async () => {
  for (const failAt of ['lookup', 'write']) {
    let released = 0, queries = 0
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
      connect: async () => ({ release() { released++ }, query: async () => {
        queries++
        if (queries === 1) return { rows: failAt === 'lookup' ? [] : [{}], command: 'SELECT', rowCount: 0 }
        throw new Error('event write failed')
      } }), end: async () => {},
    } as any }) })
    await expect(new ToolBrokerSessionService(db).attachBrokerRun({
      tenantId: 'other-tenant', sessionId: 'session-1', brokerRunId: 'run-1',
    })).rejects.toThrow(failAt === 'lookup' ? 'not found' : 'event write failed')
    expect(queries).toBe(failAt === 'lookup' ? 1 : 2)
    expect(released).toBe(1)
    await db.destroy()
  }
})
