import { describe, expect, it } from 'vitest'
import { CompiledQuery, DummyDriver, Kysely, PostgresDialect, sql } from 'kysely'
import { classifyDatabaseQuery, describeDatabaseWriteQuery, executeReadOnlyDatabaseQuery,
  isReadOnlyDatabaseQuery, ScopedQueryExecutor } from './database-query-access'
import { createWriteStatementsFinalFence, currentStepTimingsSnapshot,
  withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'
import { keysetPage } from '../db/paging'

// Compilation only; the pool is never used and no database/env is loaded.
const db = new Kysely<{ item: { id: number; label: string } }>({
  dialect: new PostgresDialect({ pool: {} as any }),
})

describe('pre-final query diagnostics without admission changes', () => {
  it('counts a modifying CTE once, includes raw DML, and never examines parameter JSON', () => {
    const modifyingCte = db.with('changed', qb => qb.deleteFrom('item').returning('id'))
      .insertInto('item').values({ id: 2, label: 'two' }).returningAll().compile()
    expect(classifyDatabaseQuery(modifyingCte).kind).toBe('write_statement')
    expect(describeDatabaseWriteQuery(modifyingCte)).toEqual({
      kind: 'write', operation: 'delete+insert', table: 'item',
    })
    const outerSelect = db.with('changed', qb => qb.deleteFrom('item').returning('id'))
      .selectFrom('changed').selectAll().compile()
    expect(classifyDatabaseQuery(outerSelect).kind).toBe('opaque_select')
    expect(describeDatabaseWriteQuery(outerSelect).kind).toBe('write')
    expect(classifyDatabaseQuery(outerSelect).kind).toBe('opaque_select')
    expect(describeDatabaseWriteQuery(CompiledQuery.raw('UPDATE public.item SET label=$1 WHERE id=$2',
      ['sensitive-value', 1]))).toEqual({ kind: 'write', operation: 'update', table: 'public.item' })
    const jsonPayload = db.selectFrom('item').selectAll().where('label', '=', {
      kind: 'DeleteQueryNode', from: { froms: [{ kind: 'TableNode', table: { identifier: { name: 'credentials' } } }] },
    } as any).compile()
    expect(describeDatabaseWriteQuery(jsonPayload).kind).toBe('none')
  })

  it('does not turn strings, comments, dollar bodies or SELECT FOR UPDATE into data writes', () => {
    for (const text of [
      "SELECT 'update secret_table set password=1'",
      "SELECT E'it\\'s UPDATE secret_table SET x=1'",
      "SELECT 'path\\', 'UPDATE secret_table SET x=1'",
      'SELECT $$ DELETE FROM secret_table $$',
      'SELECT $body$ INSERT INTO secret_table VALUES (1) $body$',
      '/* outer /* UPDATE secret_table */ nested */ SELECT 1 -- DELETE FROM secret_table',
      'SELECT * FROM public.item FOR UPDATE',
      'SELECT * FROM public.item FOR NO KEY UPDATE SKIP LOCKED',
    ]) expect(describeDatabaseWriteQuery(CompiledQuery.raw(text)).kind).toBe('unknown')
    expect(describeDatabaseWriteQuery(CompiledQuery.raw('ALTER TABLE public.item ADD COLUMN n int')).kind).toBe('write')
    expect(describeDatabaseWriteQuery(CompiledQuery.raw('SELECT public.some_mutating_function()')).kind).toBe('unknown')
  })

  it('separates true before-final invocations from later writes, failed attempts and unknown SQL', async () => {
    const values: Record<string, number> = {}
    const failure = new Error('original database failure')
    let calls = 0
    const executor = new ScopedQueryExecutor({ executeQuery: async () => {
      calls += 1
      if (calls === 3) throw failure
      return { rows: [], numAffectedRows: 1n }
    } } as any)
    await withStepTimings(values, async () => {
      const seal = createWriteStatementsFinalFence('server-tenant/server-run')
      await executor.executeQuery(db.insertInto('item').values({ id: 1, label: 'private-parameter' }).compile())
      await executor.executeQuery(CompiledQuery.raw('WITH changed AS (DELETE FROM public.item RETURNING *) SELECT * FROM changed'))
      await expect(executor.executeQuery(db.updateTable('item').set({ label: 'failed' }).compile())).rejects.toBe(failure)
      await executor.executeQuery(CompiledQuery.raw('SELECT public.some_function($1)', ['secret-parameter']))
      seal()
      seal()
      await executor.executeQuery(db.deleteFrom('item').compile())
      expect(currentStepTimingsSnapshot()).toMatchObject({ write_statements_before_final: 3,
        write_statements_after_final: 1, write_statement_class_before_final: 2,
        write_statements_before_final_succeeded: 2, write_statements_before_final_failed: 1,
        unclassified_statements_before_final: 1, write_statements_recognition_complete: 0,
        write_statements_final_sealed: 1, write_statements_measurement_complete: 1 })
    })
    expect(values.write_statements_before_final).toBe(3)
    expect(values.write_statements_measurement_closed).toBe(1)
    const details = Object.keys(values).filter(key => key.includes('.site.') && key.endsWith('.calls'))
    expect(details.length).toBeGreaterThan(0)
    expect(Object.values(values).every(Number.isFinite)).toBe(true)
    expect(JSON.stringify(values)).not.toMatch(/private-parameter|secret-parameter|server-tenant|server-run/)
    expect(JSON.stringify(values)).not.toContain('UPDATE public.item SET')
  })

  it('preserves synchronous database failure even with a frozen diagnostic receiver', async () => {
    const failure = new Error('synchronous original')
    const executor = new ScopedQueryExecutor({ executeQuery: () => { throw failure } } as any)
    const values = Object.freeze({})
    await withStepTimings(values, async () => {
      expect(() => executor.executeQuery(db.insertInto('item').values({ id: 1, label: 'a' }).compile())).toThrow(failure)
      expect(() => createWriteStatementsFinalFence(undefined as any)()).not.toThrow()
      createWriteStatementsFinalFence('owner')()
      expect(currentStepTimingsSnapshot().write_statements_before_final_failed).toBe(1)
    })
  })

  it('counts a failed write cursor once without changing its rejection', async () => {
    const failure = new Error('original cursor failure')
    const executor = new ScopedQueryExecutor({ stream: () => { throw failure } } as any)
    const values: Record<string, number> = {}
    await withStepTimings(values, async () => {
      const stream = executor.stream(CompiledQuery.raw('DELETE FROM public.item RETURNING id'), 1)
      await expect(stream.next()).rejects.toBe(failure)
      createWriteStatementsFinalFence('owner')()
      expect(currentStepTimingsSnapshot()).toMatchObject({ write_statements_before_final: 1,
        write_statements_before_final_failed: 1, write_statements_measurement_complete: 1 })
    })
  })
})

describe('scope read-only admission', () => {
  it('admits typed reads and aggregate reads', () => {
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').selectAll().where('id', 'in', [1, 2]).compile())).toBe(true)
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').select(eb => eb.fn.countAll().as('n')).compile())).toBe(true)
  })

  it('admits Kysely ordering constants only in their direction position', () => {
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').selectAll().orderBy('id', 'desc').compile())).toBe(true)
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').selectAll().orderBy('label', 'asc').compile())).toBe(true)
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').selectAll().orderBy(sql`pg_advisory_lock(1)`).compile())).toBe(false)
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').select(sql`desc`.as('value')).compile())).toBe(false)
    expect(isReadOnlyDatabaseQuery(db.selectFrom('item').selectAll().orderBy('id', 'desc').forUpdate().compile())).toBe(false)
  })

  it('admits typed keyset pages and keeps opaque caller queries exclusive', async () => {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async <R>(query: CompiledQuery<R>) => {
        statements.push(query)
        return { rows: [] }
      },
      streamQuery: async function* () { throw new Error('Keyset pages execute without streaming') },
    })
    const dialect = new PostgresDialect({ pool: {} as any })
    dialect.createDriver = () => driver
    const pageDb = new Kysely<{ item: { id: number; label: string | null } }>({ dialect })
    const query = pageDb.selectFrom('item').selectAll()
    const key = [{ column: 'label', direction: 'desc', nulls: 'first' }, 'id'] as const
    const after = Buffer.from(JSON.stringify({
      v: 1, key: [['label', 'desc', 'first'], ['id', 'asc']], values: [null, '9007199254740993'],
    })).toString('base64url')

    await keysetPage({ query, key, size: 2 })
    await keysetPage({ query, key, after, size: 2 })
    await keysetPage({ query: query.where(sql<boolean>`"id" > 0`), key, after, size: 2 })
    await keysetPage({ query: query.forUpdate(), key, after, size: 2 })
    await keysetPage({ query: query.select(eb => eb.fn('nextval', ['label']).as('sequence')), key, after, size: 2 })

    expect(statements.map(statement => classifyDatabaseQuery(statement).kind)).toEqual([
      'read_select', 'read_select', 'opaque_select', 'opaque_select', 'opaque_select',
    ])
    expect(statements[0]?.sql).toContain('cast(json_build_array(cast("label" as text), cast("id" as text)) as text)')
    expect(statements[0]?.sql).toContain('order by "label" desc nulls first, "id" asc nulls last')
    expect(statements[1]?.sql).toContain('"label" is not null or ("label" is not distinct from $1 and ("id" > $2 or "id" is null))')
    expect(statements[1]?.parameters).toEqual([null, '9007199254740993', 3])
  })

  it('keeps locks, writes, modifying CTEs, arbitrary SQL and unknown functions exclusive', () => {
    const queries = [
      db.selectFrom('item').selectAll().forUpdate().skipLocked().compile(),
      db.selectFrom('item').selectAll().forShare().compile(),
      db.insertInto('item').values({ id: 1, label: 'one' }).returningAll().compile(),
      db.with('changed', qb => qb.deleteFrom('item').returning('id')).selectFrom('changed').selectAll().compile(),
      db.selectFrom('item').select(sql<string>`nextval('counter')`.as('value')).compile(),
      db.selectFrom('item').select(eb => eb.fn('nextval', ['label']).as('value')).compile(),
      db.selectFrom('item').select(eb => eb.cast(sql`nextval('counter')`, 'text').as('value')).compile(),
      db.selectFrom('item').select(eb => eb.cast('id', sql`text`).as('value')).compile(),
      CompiledQuery.raw('select pg_advisory_lock(1)'),
      CompiledQuery.raw('select 1'),
      CompiledQuery.raw("select to_regclass('public.item') is not null as ready; delete from item"),
      CompiledQuery.raw("select to_regclass('public.item') is not null as ready, nextval('counter') as n"),
    ]
    for (const query of queries) expect(isReadOnlyDatabaseQuery(query)).toBe(false)
  })

  it('declares only the exact audited execution object and clears its declaration after failure', async () => {
    const query = CompiledQuery.raw('select * from item')
    const sibling = CompiledQuery.raw('select * from item')
    const error = new Error('transport failed')
    const executor = { executeQuery: async () => {
      expect(isReadOnlyDatabaseQuery(query)).toBe(true)
      expect(isReadOnlyDatabaseQuery(sibling)).toBe(false)
      throw error
    } }
    await expect(executeReadOnlyDatabaseQuery(executor, query)).rejects.toBe(error)
    expect(isReadOnlyDatabaseQuery(query)).toBe(false)
  })

  it('admits only the complete pure schema-existence grammar, not a SELECT prefix', () => {
    expect(isReadOnlyDatabaseQuery(CompiledQuery.raw(`
      SELECT to_regclass('public.item') IS NOT NULL
        AND to_regprocedure('public.lookup(uuid,text[],integer)') IS NOT NULL AS ready,
        pg_catalog.to_regclass('public.other') IS NOT NULL AS other_ready
    `))).toBe(true)
    expect(isReadOnlyDatabaseQuery(CompiledQuery.raw("SELECT to_regclass($1) IS NOT NULL AS ready", ['public.item']))).toBe(false)
  })
})
