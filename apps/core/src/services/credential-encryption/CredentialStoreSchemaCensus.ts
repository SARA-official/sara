import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { CREDENTIAL_ENCRYPTION_STORES, type CredentialStoreDescriptor } from './storeInventory'

export interface CredentialStoreSchemaCensusRow {
  key: string
  table: string
  state: 'ready' | 'not_deployed' | 'invalid'
  missingColumns: string[]
}

export interface CredentialSchemaCatalog {
  relationExists(table: string): Promise<boolean>
  listColumns(table: string): Promise<string[]>
}

class KyselyCredentialSchemaCatalog implements CredentialSchemaCatalog {
  constructor(private readonly db: Kysely<Database>) {}

  async relationExists(table: string): Promise<boolean> {
    const relation = await sql<{ relation_name: string | null }>`
      SELECT to_regclass(${`public.${table}`})::text AS relation_name
    `.execute(this.db)
    return Boolean(relation.rows[0]?.relation_name)
  }

  async listColumns(table: string): Promise<string[]> {
    const columns = await sql<{ column_name: string }>`
      SELECT attribute.attname::text AS column_name
        FROM pg_catalog.pg_attribute attribute
       WHERE attribute.attrelid = to_regclass(${`public.${table}`})
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
    `.execute(this.db)
    return columns.rows.map((row) => row.column_name)
  }
}

/**
 * Inspects catalog metadata only. It never selects credential rows, ciphertext,
 * secret-derived digests, tenant identifiers, or personal data.
 */
export class CredentialStoreSchemaCensus {
  private readonly catalog: CredentialSchemaCatalog

  constructor(
    db: Kysely<Database> = getDatabase(),
    catalog: CredentialSchemaCatalog = new KyselyCredentialSchemaCatalog(db)
  ) {
    this.catalog = catalog
  }

  async inspect(
    stores: readonly CredentialStoreDescriptor[] = CREDENTIAL_ENCRYPTION_STORES
  ): Promise<CredentialStoreSchemaCensusRow[]> {
    const results: CredentialStoreSchemaCensusRow[] = []
    for (const store of stores) {
      if (!(await this.catalog.relationExists(store.table))) {
        results.push({
          key: store.key,
          table: store.table,
          state: store.deployment === 'optional_historical' ? 'not_deployed' : 'invalid',
          missingColumns: [...store.encryptedColumns],
        })
        continue
      }

      const present = new Set(await this.catalog.listColumns(store.table))
      const missingColumns = store.encryptedColumns.filter((column) => !present.has(column))
      results.push({
        key: store.key,
        table: store.table,
        state: missingColumns.length === 0 ? 'ready' : 'invalid',
        missingColumns,
      })
    }
    return results
  }

  async requireReady(store: CredentialStoreDescriptor): Promise<void> {
    const result = (await this.inspect([store]))[0]
    if (result.state === 'not_deployed') {
      throw new Error('optional historical credential store is not deployed')
    }
    if (result.state !== 'ready') {
      throw new Error('credential store schema is not ready for re-encryption')
    }
  }
}
