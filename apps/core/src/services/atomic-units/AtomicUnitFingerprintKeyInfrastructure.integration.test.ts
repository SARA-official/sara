import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { AtomicUnitFingerprintService } from './AtomicUnitFingerprintService'
import {
  Aes256GcmFingerprintKeyEncryptionBoundary,
  KyselyTenantFingerprintKeyStore,
  type FingerprintWrappingKeyResolver,
} from './AtomicUnitFingerprintKeyInfrastructure'

const rehearsalDatabaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = rehearsalDatabaseUrl ? describe.sequential : describe.skip
const { Pool } = pg

class TestKeyring implements FingerprintWrappingKeyResolver {
  private readonly keys = new Map<string, Buffer>([
    ['test-kek-v1', Buffer.from('41'.repeat(32), 'hex')],
    ['test-kek-v2', Buffer.from('42'.repeat(32), 'hex')],
  ])

  resolve(version: string): Buffer {
    const key = this.keys.get(version)
    if (!key) throw new Error(`Unknown test wrapping key: ${version}`)
    return Buffer.from(key)
  }
}

async function configureRuntimeConnection(
  pool: pg.Pool,
  tenantId: string,
  userId: string
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('RESET ROLE')
    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT
         set_config('app.tenant_id', $1, false),
         set_config('app.user_id', $2, false),
         set_config('app.tenant_role', 'admin', false),
         set_config('app.is_platform_admin', 'false', false)`,
      [tenantId, userId]
    )
  } finally {
    client.release()
  }
}

rehearsal('Atomic Unit fingerprint key infrastructure on PostgreSQL', () => {
  it('provisions, reads, and rewraps one tenant key without direct table access', async () => {
    const tenantId = randomUUID()
    const userId = randomUUID()
    const adminPool = new Pool({ connectionString: rehearsalDatabaseUrl, max: 2 })
    let runtimePool: pg.Pool | undefined
    let runtimeDb: Kysely<Database> | undefined

    try {
      const ready = await adminPool.query<{ ready: boolean }>(`
        SELECT
          to_regclass('public.atomic_unit_tenant_fingerprint_key') IS NOT NULL
          AND to_regprocedure(
            'public.atomic_unit_get_encrypted_fingerprint_key_v1(uuid)'
          ) IS NOT NULL
          AND to_regprocedure(
            'public.atomic_unit_put_fingerprint_key_if_absent_v1(uuid,bytea,bytea,bytea,text,integer)'
          ) IS NOT NULL
          AND to_regprocedure(
            'public.atomic_unit_compare_and_swap_fingerprint_key_v1(uuid,bytea,bytea,bytea,text,integer,bytea,bytea,bytea,text)'
          ) IS NOT NULL AS ready
      `)
      if (!ready.rows[0]?.ready) {
        throw new Error('The isolated rehearsal database lacks the AU1 fingerprint key boundary.')
      }

      await adminPool.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2)`, [
        tenantId,
        `AU fingerprint key ${tenantId.slice(0, 8)}`,
      ])
      runtimePool = new Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
      await configureRuntimeConnection(runtimePool, tenantId, userId)
      runtimeDb = new Kysely<Database>({
        dialect: new PostgresDialect({ pool: runtimePool }),
      })

      const keyStore = new KyselyTenantFingerprintKeyStore(runtimeDb)
      const fingerprints = new AtomicUnitFingerprintService(
        keyStore,
        new Aes256GcmFingerprintKeyEncryptionBoundary(new TestKeyring(), () =>
          Buffer.from('43'.repeat(12), 'hex')
        ),
        { randomBytes: () => Buffer.from('44'.repeat(32), 'hex') }
      )

      await expect(fingerprints.provisionTenantKey(tenantId, 'test-kek-v1')).resolves.toEqual({
        tenantId,
        keyVersion: 1,
        wrappingKeyVersion: 'test-kek-v1',
      })
      const first = await fingerprints.semanticFingerprint({
        tenantId,
        workspaceKey: '00000000-0000-0000-0000-000000000000',
        primaryScope: {
          class: 'object',
          ref: { tenant_id: tenantId, object_type: 'initiative', object_id: 'initiative-1' },
        },
        meaning: {
          subject: { tenant_id: tenantId, object_type: 'initiative', object_id: 'initiative-1' },
          label: { key: 'initiative.target_date', version: 1 },
          unit_type: 'state',
          value: { type: 'date', value: '2026-08-15' },
          qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        },
      })
      await expect(fingerprints.rewrapTenantKey(tenantId, 'test-kek-v2')).resolves.toEqual({
        tenantId,
        keyVersion: 1,
        wrappingKeyVersion: 'test-kek-v2',
      })
      await expect(
        fingerprints.semanticFingerprint({
          tenantId,
          workspaceKey: '00000000-0000-0000-0000-000000000000',
          primaryScope: {
            class: 'object',
            ref: { tenant_id: tenantId, object_type: 'initiative', object_id: 'initiative-1' },
          },
          meaning: {
            subject: {
              tenant_id: tenantId,
              object_type: 'initiative',
              object_id: 'initiative-1',
            },
            label: { key: 'initiative.target_date', version: 1 },
            unit_type: 'state',
            value: { type: 'date', value: '2026-08-15' },
            qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
          },
        })
      ).resolves.toEqual(first)

      await expect(
        runtimeDb.selectFrom('atomic_unit_tenant_fingerprint_key').selectAll().execute()
      ).rejects.toMatchObject({ code: '42501' })

      const stored = await adminPool.query<{
        wrap_key_version: string
        plaintext_is_absent: boolean
      }>(
        `SELECT
           wrap_key_version,
           encrypted_key <> $2::bytea AS plaintext_is_absent
         FROM public.atomic_unit_tenant_fingerprint_key
         WHERE tenant_id = $1`,
        [tenantId, Buffer.from('44'.repeat(32), 'hex')]
      )
      expect(stored.rows).toEqual([{ wrap_key_version: 'test-kek-v2', plaintext_is_absent: true }])
    } finally {
      if (runtimeDb) await runtimeDb.destroy()
      else if (runtimePool) await runtimePool.end()
      await adminPool.query(`DELETE FROM public.tenant WHERE id = $1`, [tenantId])
      await adminPool.end()
    }
  }, 30_000)
})
