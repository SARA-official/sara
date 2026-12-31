import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { ObjectIdentityResolverService } from './ObjectIdentityResolverService'

const tenantId = randomUUID()
const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
    }),
  }),
})
const resolver = new ObjectIdentityResolverService(db)
const refs = [randomUUID(), randomUUID(), randomUUID()]

describe('M11 three-tier object identity resolver', () => {
  beforeAll(async () => {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `identity-${tenantId.slice(0, 8)}` } as any)
      .execute()
    await db
      .insertInto('object_ref')
      .values(
        refs.map((id, index) => ({
          id,
          tenant_id: tenantId,
          workspace_id: null,
          object_type: 'contact',
          object_id: randomUUID(),
          source_kind: 'provider_synced',
          source_provider: index === 0 ? 'fixture' : 'other',
          source_external_id: index === 0 ? 'exact-42' : `other-${index}`,
          source_account_id: null,
          owner_user_id: null,
          creator_user_id: null,
          active_hat_id: null,
          source_hash: `hash-${index}`,
          source_version: 1,
          visibility_scope: 'tenant',
          privacy_flags: sql`'{}'::jsonb`,
          no_ai_usage: false,
          ai_enrichment_state: 'completed',
          deleted_at: null,
        })) as any
      )
      .execute()
    await db
      .insertInto('object_field_definition')
      .values({
        field_key: `identity.fixture.${tenantId.slice(0, 8)}`,
        label: 'Identity fixture',
        description: null,
        value_type: 'string',
        field_group: 'identity',
        applies_to_object_types: ['contact'],
        applies_to_schema_profiles: [],
        aliases: [],
        examples: sql`'[]'::jsonb`,
        is_core: false,
        is_sensitive: false,
        is_searchable: true,
        is_agent_visible: false,
      } as any)
      .execute()
    await db
      .insertInto('prepared_object_field')
      .values({
        tenant_id: tenantId,
        object_ref_id: refs[1],
        metadata_id: null,
        field_key: `identity.fixture.${tenantId.slice(0, 8)}`,
        field_label: 'Identity fixture',
        value_text: 'Shared Structured Value',
        source_method: 'human_review',
        confidence: 'high',
        confidence_score: 100,
        evidence_refs: sql`'[]'::jsonb`,
        verified_snippet_ids: [],
        is_verified: true,
      } as any)
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db
      .deleteFrom('object_field_definition')
      .where('field_key', '=', `identity.fixture.${tenantId.slice(0, 8)}`)
      .execute()
    await db.destroy()
  })

  it('returns a unique provider identity as deterministic', async () => {
    const result = await resolver.resolve({
      tenantId,
      objectType: 'contact',
      sourceProvider: 'fixture',
      sourceExternalId: 'exact-42',
    })
    expect(result.ambiguous).toBe(false)
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]).toMatchObject({
      object_ref_id: refs[0],
      tier: 'deterministic',
      score: 1,
    })
  })

  it('returns structured and contextual candidates without deterministic authority', async () => {
    const result = await resolver.resolve({
      tenantId,
      objectType: 'contact',
      structuredSignals: [
        { key: `identity.fixture.${tenantId.slice(0, 8)}`, value: ' shared structured value ' },
      ],
      contextualCandidateRefs: [refs[2]],
    })
    expect(result.matches.find((item) => item.object_ref_id === refs[1])?.tier).toBe(
      'structured_match'
    )
    expect(result.matches.find((item) => item.object_ref_id === refs[2])?.tier).toBe(
      'contextual_link'
    )
    expect(result.matches.every((item) => item.deterministic_key === null)).toBe(true)
  })
})
