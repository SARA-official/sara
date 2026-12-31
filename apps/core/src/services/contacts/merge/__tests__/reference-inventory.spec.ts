import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { referenceInventory } from '../reference-inventory'

describe('merge reference inventory', () => {
  it('scopes dynamic person FKs through their own tenant or a discovered owning parent', async () => {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          if (query.sql.includes('from pg_constraint fk'))
            return {
              rows: [
                {
                  table_name: 'person_project',
                  column_name: 'person_id',
                  has_tenant_id: true,
                  parent_table: null,
                  parent_column: null,
                  parent_key: null,
                },
                {
                  table_name: 'initiative_stakeholder',
                  column_name: 'person_id',
                  has_tenant_id: false,
                  parent_table: 'initiative',
                  parent_column: 'id',
                  parent_key: 'initiative_id',
                },
                {
                  table_name: 'interaction_participant',
                  column_name: 'person_id',
                  has_tenant_id: false,
                  parent_table: 'interaction',
                  parent_column: 'id',
                  parent_key: 'interaction_id',
                },
                {
                  table_name: 'orphan_reference',
                  column_name: 'person_id',
                  has_tenant_id: false,
                  parent_table: null,
                  parent_column: null,
                  parent_key: null,
                },
              ],
            }
          return { rows: [{ count: '2' }] }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('not used')
        },
      }) as never
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const tenant = '00000000-0000-4000-8000-000000000001'
    const source = '00000000-0000-4000-8000-000000000101'
    const result = await referenceInventory(db, tenant, [source])
    expect(result).toHaveLength(6)
    expect(result.find((row) => row.table === 'orphan_reference')?.coverage_reason).toBe(
      'tenant_validated_source_ids_rls_only'
    )
    const query = (table: string) =>
      statements.find((item) => item.sql.includes(`"public"."${table}"`))!
    expect(query('person_project').sql).toContain('child.tenant_id')
    for (const [table, parent, key] of [
      ['initiative_stakeholder', 'initiative', 'initiative_id'],
      ['interaction_participant', 'interaction', 'interaction_id'],
    ]) {
      expect(query(table).sql).toContain(`"public"."${parent}"`)
      expect(query(table).sql).toContain(`child."${key}"`)
      expect(query(table).parameters).toContain(tenant)
    }
    expect(query('orphan_reference').sql).not.toContain('tenant_id')
    expect(query('orphan_reference').parameters).toContain(source)
    await db.destroy()
  })
})
