import { CompiledQuery, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { expect, it } from 'vitest'
import { DatabaseConnectionScope } from '../../../config/database-connection-scope'
import { KyselyAIPriceCatalog } from './AIUsagePricingService'

const version = (sku: string, rate: string, from: string, until: string) => ({ id: sku + rate, scope: 'platform', tenant_id: null, resolved_provider: 'p',
  credential_alias: null, exact_model: 'm', protocol: 'x', sku, unit: 'token', currency: 'USD', rate_micros: rate, unit_quantity: '1000000', prompt_tokens_min: null,
  prompt_tokens_max: null, effective_from: new Date(from), effective_until: new Date(until), source_kind: 'manual', source_revision: 'r' })
const rows = [version('input', '1', '2026-11-01', '2026-12-01'), version('input', '2', '2026-12-01', '2027-01-01'), version('output', '9', '2026-11-01', '2027-01-01')]

it('prices parallel calls and all their units from one read, each by its own unit and time', async () => {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const catalog = new KyselyAIPriceCatalog(db)
  const ask = (sku: string, at: string) => catalog.resolve({ tenantId: 't', resolvedProvider: 'p', credentialAlias: null, exactModel: 'm', protocol: 'x',
    sku, unit: 'token', currency: 'USD', occurredAt: new Date(at) } as never)
  const scope = new DatabaseConnectionScope()
  const found = await scope.run(() => Promise.all(Array.from({ length: 12 }, () => [ask('input', '2026-12-29'), ask('output', '2026-12-29')]).flat()
    .concat(ask('input', '2026-11-15'), ask('input', '2025-01-01'))))
  expect(found.map(price => price?.rateMicros ?? null)).toEqual([...Array.from({ length: 12 }, () => [2n, 9n]).flat(), 1n, null])
  expect(queries).toHaveLength(1)
  // Not a cache: whoever asks later reads again.
  await scope.run(() => ask('input', '2026-12-29'))
  expect(queries).toHaveLength(2)
  await scope.close()
})
