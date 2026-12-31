import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { KyselyAtomicUnitReviewRepository } from './AtomicUnitReviewRepository'

const tenantId = randomUUID()
const objectRefId = randomUUID()
const objectId = randomUUID()
const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL!, max: 1 }),
  }),
})

describe('Atomic Unit Review repository on isolated PostgreSQL', () => {
  beforeAll(async () => {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `atomic-review-${tenantId.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: tenantId,
        workspace_id: null,
        object_type: 'contact',
        object_id: objectId,
        source_kind: 'user_created',
        source_provider: null,
        source_external_id: null,
        source_account_id: null,
        owner_user_id: null,
        creator_user_id: null,
        active_hat_id: null,
        source_hash: `atomic-review-${objectRefId}`,
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: sql`'{}'::jsonb`,
        no_ai_usage: false,
        ai_enrichment_state: 'pending',
        enrichment_error: null,
      } as never)
      .execute()
    await db
      .insertInto('prepared_object_relation_candidate')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        source_object_ref_id: objectRefId,
        target_object_ref_id: null,
        target_object_type: 'company',
        target_object_id: randomUUID(),
        relation_type: 'related_to',
        relation_label: 'Related company',
        confidence_score: 0.6,
        candidate_status: 'pending',
        candidate_source: 'system_rule',
        evidence: sql`'{}'::jsonb`,
      } as never)
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
  })

  it('searches UUID-backed object references without an operator mismatch', async () => {
    const repository = new KyselyAtomicUnitReviewRepository(db)

    await expect(
      repository.searchObjects({ tenantId, query: '', offset: 0, limit: 25 })
    ).resolves.toMatchObject({
      items: [
        {
          objectRefId,
          objectType: 'contact',
          objectId,
          name: 'Contact',
        },
      ],
      hasMore: false,
    })
  })

  it('loads a UUID-backed object label without an operator mismatch', async () => {
    const repository = new KyselyAtomicUnitReviewRepository(db)

    await expect(repository.getObject({ tenantId, objectRefId })).resolves.toMatchObject({
      objectRefId,
      objectType: 'contact',
      objectId,
      name: 'Contact',
    })
  })
})
