import pg from 'pg'
import { Kysely, PostgresDialect } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import {
  KyselyGeneralCredentialReencryptionRepository,
  type GeneralCredentialStoreKey,
} from './GeneralCredentialReencryptionAdapter'
import { KyselyTenantApiKeyReencryptionRepository } from './TenantApiKeyReencryptionAdapter'

const databaseUrl = process.env.SARA_CREDENTIAL_ADAPTER_REHEARSAL_DATABASE_URL || null
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const safeDatabaseName = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu

function assertSafeDatabaseUrl(value: string): void {
  const databaseName = decodeURIComponent(new URL(value).pathname.replace(/^\/+/, ''))
  if (!safeDatabaseName.test(databaseName)) {
    throw new Error(
      `Refusing credential-adapter rehearsal database "${databaseName}"; use an isolated test/ci/rehearsal/scratch database.`
    )
  }
}

const ids = {
  tenantA: '10000000-0000-4000-8000-000000000001',
  tenantB: '10000000-0000-4000-8000-000000000002',
  account: '20000000-0000-4000-8000-000000000001',
  apiKey: '30000000-0000-4000-8000-000000000001',
  secret: '40000000-0000-4000-8000-000000000001',
  oauth: '50000000-0000-4000-8000-000000000001',
  telegram: '60000000-0000-4000-8000-000000000001',
  bootstrap: '70000000-0000-4000-8000-000000000001',
}

let pool: pg.Pool | null = null
let db: Kysely<Database> | null = null

rehearsal('credential re-encryption store adapters SQL rehearsal', () => {
  beforeAll(async () => {
    assertSafeDatabaseUrl(databaseUrl!)
    pool = new pg.Pool({ connectionString: databaseUrl!, max: 1 })
    db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    await pool.query('BEGIN')
    await pool.query(`
      CREATE TABLE tenant (id uuid PRIMARY KEY);
      CREATE TABLE tenant_api_keys (
        id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL REFERENCES tenant(id),
        key_encrypted text NOT NULL,
        key_iv text NOT NULL,
        key_salt text NOT NULL,
        key_tag text NOT NULL,
        key_version text NULL,
        is_active boolean NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE integration_account (
        id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL REFERENCES tenant(id),
        status text NOT NULL
      );
      CREATE TABLE integration_secret (
        id uuid PRIMARY KEY,
        integration_account_id uuid NOT NULL REFERENCES integration_account(id),
        secret_ciphertext text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE integration_oauth_client_config (
        id uuid PRIMARY KEY,
        scope text NOT NULL,
        tenant_id uuid NULL REFERENCES tenant(id),
        client_secret_ciphertext text NOT NULL,
        is_active boolean NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE integration_telegram_tenant_credential (
        id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL REFERENCES tenant(id),
        secret_ciphertext text NOT NULL,
        is_active boolean NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE tenant_bootstrap_operation (
        id uuid PRIMARY KEY,
        tenant_id uuid NULL REFERENCES tenant(id),
        invitation_token_ciphertext text NULL,
        invitation_claimed_at timestamptz NULL,
        invitation_expires_at timestamptz NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `)
    await pool.query('INSERT INTO tenant (id) VALUES ($1), ($2)', [ids.tenantA, ids.tenantB])
    await pool.query(
      `INSERT INTO tenant_api_keys
         (id, tenant_id, key_encrypted, key_iv, key_salt, key_tag, key_version, is_active)
       VALUES ($1, $2, 'api-old', 'iv-old', 'salt-old', 'tag-old', 'api-v1', true)`,
      [ids.apiKey, ids.tenantA]
    )
    await pool.query(
      `INSERT INTO integration_account (id, tenant_id, status) VALUES ($1, $2, 'active')`,
      [ids.account, ids.tenantA]
    )
    await pool.query(
      `INSERT INTO integration_secret
         (id, integration_account_id, secret_ciphertext)
       VALUES ($1, $2, 'general-old')`,
      [ids.secret, ids.account]
    )
    await pool.query(
      `INSERT INTO integration_oauth_client_config
         (id, scope, tenant_id, client_secret_ciphertext, is_active)
       VALUES ($1, 'tenant', $2, 'general-old', true)`,
      [ids.oauth, ids.tenantA]
    )
    await pool.query(
      `INSERT INTO integration_telegram_tenant_credential
         (id, tenant_id, secret_ciphertext, is_active)
       VALUES ($1, $2, 'general-old', true)`,
      [ids.telegram, ids.tenantA]
    )
    await pool.query(
      `INSERT INTO tenant_bootstrap_operation
         (id, tenant_id, invitation_token_ciphertext, invitation_expires_at)
       VALUES ($1, $2, 'general-old', now() + interval '1 hour')`,
      [ids.bootstrap, ids.tenantA]
    )
  }, 30_000)

  afterAll(async () => {
    await pool?.query('ROLLBACK')
    await db?.destroy()
  })

  it('pages and compare-and-swaps only the requested tenant API-key row', async () => {
    const repository = new KyselyTenantApiKeyReencryptionRepository(db!)
    const page = await repository.discover({
      tenantId: ids.tenantA,
      afterId: null,
      sourceKeyVersion: 'api-v1',
      legacyKeyVersion: 'api-v1',
      limit: 10,
    })
    expect(page.records).toEqual([
      { id: ids.apiKey, tenantId: ids.tenantA, sourceVersion: 'api-v1' },
    ])
    expect(
      await repository.discover({
        tenantId: ids.tenantB,
        afterId: null,
        sourceKeyVersion: 'api-v1',
        legacyKeyVersion: 'api-v1',
        limit: 10,
      })
    ).toMatchObject({ records: [] })

    const source = await repository.load(ids.apiKey, ids.tenantA)
    expect(source).not.toBeNull()
    await expect(
      repository.compareAndSwap({
        source: source!,
        replacement: {
          encrypted: 'api-new',
          iv: 'iv-new',
          salt: 'salt-new',
          tag: 'tag-new',
          keyVersion: 'api-v2',
        },
      })
    ).resolves.toBe(true)
    await expect(
      repository.compareAndSwap({
        source: source!,
        replacement: {
          encrypted: 'api-overwrite',
          iv: 'iv-overwrite',
          salt: 'salt-overwrite',
          tag: 'tag-overwrite',
          keyVersion: 'api-v2',
        },
      })
    ).resolves.toBe(false)
  })

  it('uses tenant-scoped store-specific predicates for every active general store', async () => {
    const repository = new KyselyGeneralCredentialReencryptionRepository(db!)
    const stores: Array<[GeneralCredentialStoreKey, string]> = [
      ['integration_secret.payload', ids.secret],
      ['integration_oauth_client_config.client_secret', ids.oauth],
      ['integration_telegram_tenant_credential.payload', ids.telegram],
      ['tenant_bootstrap_operation.invitation_token', ids.bootstrap],
    ]
    for (const [storeKey, id] of stores) {
      const page = await repository.discover({
        storeKey,
        tenantId: ids.tenantA,
        afterId: null,
        limit: 10,
      })
      expect(page.rows.map((row) => row.id)).toEqual([id])
      expect(
        await repository.discover({
          storeKey,
          tenantId: ids.tenantB,
          afterId: null,
          limit: 10,
        })
      ).toMatchObject({ rows: [] })
      await expect(
        repository.compareAndSwap({
          storeKey,
          source: page.rows[0],
          replacement: `general-new-${id}`,
        })
      ).resolves.toBe(true)
      await expect(
        repository.compareAndSwap({
          storeKey,
          source: page.rows[0],
          replacement: `general-overwrite-${id}`,
        })
      ).resolves.toBe(false)
    }
  })
})
