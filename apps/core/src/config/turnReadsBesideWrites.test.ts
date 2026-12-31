// Two plain reads of every chat turn. As their own SQL they once waited for the single write slot of the turn.
import { DummyDriver, Kysely, PostgresDialect } from 'kysely'
import { expect, it, vi } from 'vitest'
vi.mock('./env', () => ({ env: {}, workerQueueGateValues: ['chat'], heartbeatLaneGateValues: ['chat'], preparedAdvanceWorkLaneGateValues: ['chat'] }))
vi.mock('./database', () => ({ getDatabase: () => ({}) }))
import { currentDatabaseCallClass, isReadOnlyDatabaseConsumer, ScopedQueryExecutor } from './database-query-access'
import { readProactiveOperationBindings } from '../services/ProactivePolicy'
import { ToolBrokerRunService } from '../toolbroker/ToolBrokerRunService'

const id = (n: number) => '00000000-0000-4000-8000-00000000000' + n
function database(rows: object[]) {
  const seen: { kind: string; readOnly: boolean; sql: string; parameters: readonly unknown[] }[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
    seen.push({ kind: currentDatabaseCallClass(), readOnly: isReadOnlyDatabaseConsumer(), sql: query.sql, parameters: query.parameters }); return { rows } } }) as never
  const dialect = new PostgresDialect({ pool: async () => { throw new Error('no pool') } })
  dialect.createDriver = () => driver
  const root = new Kysely<any>({ dialect })
  return { seen, db: new Kysely<any>({ config: { dialect }, dialect, driver, executor: new ScopedQueryExecutor(root.getExecutor()) } as never) }
}

it('asks for a stopped read without waiting for a write', async () => {
  const { db, seen } = database([{ id: id(1), status: 'cancel_requested' }, { id: id(2), status: 'running' }])
  await expect(new ToolBrokerRunService(db).cancellationRequestedRunIds(id(9), [id(1), id(2)])).resolves.toEqual(new Set([id(1)]))
  expect(seen).toMatchObject([{ kind: 'audited_read', readOnly: true, parameters: [id(9), [id(1), id(2)]] }])
})

it('asks for the Proactive origin without waiting for a write', async () => {
  const { db, seen } = database([{ needs_ancestry: false }])
  await expect(readProactiveOperationBindings(db, { tenantId: id(9), toolName: 'workspace_read', runtime: { sessionId: id(1), runId: id(2) } } as never)).resolves.toEqual([])
  expect(seen).toMatchObject([{ kind: 'audited_read', readOnly: true }])
})
