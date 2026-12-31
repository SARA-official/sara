import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely'
import { describe, expect, it } from 'vitest'
import { persistDataChangeObservations, type DataChangeObservationInput } from './fieldObservations'

function database() {
  const statements: CompiledQuery[] = []
  const observations = new Map<string, { id: string; observation_hash: string; source_version: unknown }>()
  let commits = 0, rollbacks = 0
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      if (query.sql.includes('INSERT INTO public.data_change_field_observation')) {
        const field = String(query.parameters[8])
        if (observations.has(field)) return { rows: [] }
        const row = { id: `observation:${field}`, observation_hash: String(query.parameters[14]), source_version:query.parameters[12] }
        observations.set(field, row)
        return { rows: [{ id: row.id }] as R[] }
      }
      if (query.sql.includes('SELECT id, observation_hash'))
        return { rows: [observations.get(String(query.parameters[6]))] as R[] }
      return { rows: [] }
    },
    async *streamQuery() { throw new Error('streaming not used') },
  }
  const driver: Driver = {
    async init() {}, async acquireConnection() { return connection }, async beginTransaction() {},
    async commitTransaction() { commits++ }, async rollbackTransaction() { rollbacks++ },
    async releaseConnection() {}, async destroy() {},
  }
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, statements, counts: () => ({ commits, rollbacks }) }
}

const input: DataChangeObservationInput = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
  agentId: '00000000-0000-4000-8000-000000000003',
  runId: '00000000-0000-4000-8000-000000000004',
  stepId: '00000000-0000-4000-8000-000000000005',
  toolCallId: 'call-1', entity: 'contact',
  recordRef: 'contact:00000000-0000-4000-8000-000000000006',
  fields: { gender: 'male', preferred_language: 'de' },
  fieldProvenance: { gender: { source_ref: 'document:source-1',
    quote_or_reason: 'Sehr geehrter Herr – ausdrücklich im gelesenen Dokument.' } },
}

describe('data.change durable field observations', () => {
  it('marks absent evidence no_source and keeps a private quote out of shared contact observations', async () => {
    const { db, statements, counts } = database()
    expect(await persistDataChangeObservations(db, input)).toEqual({ count: 2, sourced: 1, noSource: 1 })
    const generic = statements.filter(query => query.sql.includes('INSERT INTO public.data_change_field_observation'))
    expect(generic.map(query => query.parameters[10])).toEqual(['sourced', 'no_source'])
    expect(generic[0].parameters[12]).toMatch(/^observed_capture:[a-f0-9]{64}$/)
    expect(generic[1].parameters.slice(11, 14)).toEqual([null, null, null])
    const contacts = statements.filter(query => query.sql.includes('INSERT INTO public.contact_field_observation'))
    expect(contacts).toHaveLength(2)
    expect(contacts.every(query => !query.parameters.includes(input.fieldProvenance!.gender.quote_or_reason))).toBe(true)
    expect(contacts[0].parameters).toContain('provider')
    expect(contacts[0].parameters).toContain('unknown')
    expect(contacts[0].parameters).toContain(JSON.stringify({
      data_change_observation_id: 'observation:gender', source_status: 'sourced',
    }))
    expect(counts()).toEqual({ commits: 1, rollbacks: 0 })
  })

  it('replays the same observation and refuses to relabel changed values under the same execution identity', async () => {
    const { db, counts } = database()
    const task: DataChangeObservationInput = { ...input, entity: 'task', recordRef: 'task:one',
      fields: { title: 'Auftrag' }, fieldProvenance: undefined }
    await persistDataChangeObservations(db, task)
    await persistDataChangeObservations(db, task)
    await expect(persistDataChangeObservations(db, { ...task, fields: { title: 'Anderer Auftrag' } }))
      .rejects.toThrow('DATA_CHANGE_OBSERVATION_REPLAY_MISMATCH')
    expect(counts()).toEqual({ commits: 2, rollbacks: 1 })
  })

  it('retains the first source capture on a replay with the same values and citation',async()=>{
    const {db,statements}=database()
    const first={...input,fields:{gender:'male'},fieldProvenance:{gender:{...input.fieldProvenance!.gender,sourceVersion:'capture:first'}}}
    await persistDataChangeObservations(db,first)
    await persistDataChangeObservations(db,{...first,fieldProvenance:{gender:{...first.fieldProvenance.gender,sourceVersion:'capture:reread'}}})
    const contacts=statements.filter(query=>query.sql.includes('INSERT INTO public.contact_field_observation'))
    expect(contacts[1].parameters[8]).toBe(contacts[0].parameters[8])
    expect(contacts[1].parameters[8]).toContain('capture:first')
  })

  it('rejects overlong source evidence explicitly before starting a transaction', async () => {
    const { db, statements, counts } = database()
    await expect(persistDataChangeObservations(db, { ...input,
      fieldProvenance: { gender: { source_ref: 'source:one', quote_or_reason: 'x'.repeat(1501) } } }))
      .rejects.toThrow('DATA_CHANGE_OBSERVATION_SOURCE_INVALID')
    expect(statements).toEqual([])
    expect(counts()).toEqual({ commits: 0, rollbacks: 0 })
  })
})
