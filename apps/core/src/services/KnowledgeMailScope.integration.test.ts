import { randomUUID } from 'node:crypto'
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY } from './KnowledgeMailScope'
import { KnowledgeRecordService } from './KnowledgeRecordService'
import { KnowledgeRetrievalService } from './KnowledgeRetrievalService'
import { StartService } from './StartService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { createTenantContextTestDb } from '../tests/heartbeat/test-fixtures'

/**
 * Issue 1294 against the real Schema V1: the one read predicate evaluated by Postgres, not by a
 * string match. One tenant holds a record of every kind the predicate decides on, all current and
 * all matching the same search word, and each tenant-wide reader must return exactly the allowed
 * half. Records generated before the fix are seeded directly, because denying them at read time
 * (without rewriting them) is the point.
 */

vi.mock('./KnowledgeFragmentService', () => ({
  KnowledgeFragmentService: class KnowledgeFragmentServiceTestDouble {
    async vectorSearch() {
      return []
    }
  },
}))

const pool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!, max: 2 })
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

const tenantId = randomUUID()
const userId = randomUUID()
const accountId = randomUUID()
const threadId = randomUUID()
const messageId = randomUUID()
const contactId = randomUUID()
const workspaceAssetId = randomUUID()
const attachmentAssetId = randomUUID()
const sourcedAssetId = randomUUID()
const word = `zebra${tenantId.replaceAll('-', '').slice(0, 10)}`

type Seed = {
  key: string
  recordType: string
  entityType: string
  entityId: string
  allowed: boolean
  metadata?: Record<string, unknown>
}

const seeds: Seed[] = [
  {
    key: 'note',
    recordType: 'note_summary',
    entityType: 'note',
    entityId: randomUUID(),
    allowed: true,
  },
  {
    key: 'email',
    recordType: 'email_summary',
    entityType: 'email_message',
    entityId: messageId,
    allowed: false,
  },
  {
    key: 'thread',
    recordType: 'thread_summary',
    entityType: 'email_thread',
    entityId: threadId,
    allowed: false,
  },
  {
    key: 'cohort',
    recordType: 'cohort_summary',
    entityType: 'communication_cohort',
    entityId: randomUUID(),
    allowed: false,
  },
  {
    key: 'workstream',
    recordType: 'workstream_summary',
    entityType: 'communication_workstream',
    entityId: randomUUID(),
    allowed: false,
  },
  {
    key: 'workspace-asset',
    recordType: 'asset_digest',
    entityType: 'asset',
    entityId: workspaceAssetId,
    allowed: true,
  },
  {
    key: 'attachment-asset',
    recordType: 'asset_digest',
    entityType: 'asset',
    entityId: attachmentAssetId,
    allowed: false,
  },
  {
    key: 'sourced-asset',
    recordType: 'asset_digest',
    entityType: 'asset',
    entityId: sourcedAssetId,
    allowed: false,
  },
  {
    key: 'legacy-rollup',
    recordType: 'contact_rollup',
    entityType: 'contact',
    entityId: contactId,
    allowed: false,
  },
  {
    key: 'legacy-status',
    recordType: 'contact_latest_status',
    entityType: 'contact',
    entityId: contactId,
    allowed: false,
  },
  {
    key: 'aggregate-rollup',
    recordType: 'contact_rollup',
    entityType: 'contact',
    entityId: contactId,
    allowed: true,
    metadata: { mail_content_scope: CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY },
  },
  {
    key: 'external-rollup',
    recordType: 'contact_rollup',
    entityType: 'external_contact',
    entityId: randomUUID(),
    allowed: true,
  },
]
const recordIds = new Map(seeds.map((seed) => [seed.key, randomUUID()]))
const allowedIds = seeds.filter((seed) => seed.allowed).map((seed) => recordIds.get(seed.key)!)
const deniedIds = seeds.filter((seed) => !seed.allowed).map((seed) => recordIds.get(seed.key)!)

async function query(text: string, values: unknown[] = []) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Source invalidation triggers enforce tenant scope even for fixture administrators.
    await client.query(`SELECT set_config('app.tenant_id', $1, true),
      set_config('app.user_id', $2, true), set_config('app.is_platform_admin', 'false', true)`,
    [tenantId, userId])
    await client.query(text, values)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

async function cleanup() {
  await query('DELETE FROM public.ai_retrieval_trace WHERE tenant_id = $1', [tenantId])
  await query('DELETE FROM public.ai_knowledge_record WHERE tenant_id = $1', [tenantId])
  await query('DELETE FROM public.email_attachment WHERE tenant_id = $1', [tenantId])
  await query(
    'DELETE FROM public.asset_sources WHERE asset_id IN (SELECT id FROM public.assets WHERE tenant_id = $1)',
    [tenantId]
  )
  await query('DELETE FROM public.assets WHERE tenant_id = $1', [tenantId])
  await query('DELETE FROM public.email_message WHERE tenant_id = $1', [tenantId])
  await query('DELETE FROM public.email_thread WHERE tenant_id = $1', [tenantId])
  await query('DELETE FROM public.integration_account WHERE tenant_id = $1', [tenantId])
  // Source invalidation needs its tenant to exist while each source ref is deleted.
  await query('DELETE FROM public.object_ref WHERE tenant_id = $1', [tenantId])
  // Cascades to the writer controls, which refuse a direct delete while their tenant exists.
  await query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
  await query('DELETE FROM auth.users WHERE id = $1', [userId])
}

beforeAll(async () => {
  const marker = `mail-scope-${tenantId.slice(0, 8)}`
  await query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [tenantId, marker])
  await query(
    `INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data,
       raw_user_meta_data, created_at, updated_at)
     VALUES ($1, 'authenticated', 'authenticated', $2, '', $3::jsonb, '{}'::jsonb, now(), now())`,
    [userId, `${marker}@mail-scope.invalid`, JSON.stringify({ tenant_id: tenantId })]
  )
  await query(
    `INSERT INTO public.integration_account (
       id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
       status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary)
     VALUES ($1, $2, $3, 'imap', $4, $5, $6, 'active', $7::jsonb, '{}'::jsonb, '{}'::jsonb, now(), true)`,
    [
      accountId,
      tenantId,
      userId,
      `imap-${marker}@mail-scope.invalid`,
      marker,
      marker,
      JSON.stringify({ mail: true, contacts: false, calendar: false }),
    ]
  )
  await query(
    `INSERT INTO public.email_thread (
       id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
       subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction)
     VALUES ($1, $2, $3, 'imap', $4, $5, 'private', 'Private', now(), 1, 'a@mail-scope.invalid', 'inbound')`,
    [threadId, tenantId, userId, accountId, `thread-${marker}`]
  )
  await query(
    `INSERT INTO public.email_message (
       id, tenant_id, user_id, thread_id, source_provider, source_account_id, source_object_id,
       from_addr, to_addrs, subject, snippet, body_text, direction, received_at, sent_at,
       from_email_norm, from_name, provider_message_id, provider_thread_id, flags, raw)
     VALUES ($1, $2, $3, $4, 'imap', $5, $6, '{}'::jsonb, '[]'::jsonb, 'Private', 'Private',
       'Private body', 'inbound', now(), now(), 'a@mail-scope.invalid', 'A', $6, $7,
       '{}'::jsonb, '{}'::jsonb)`,
    [messageId, tenantId, userId, threadId, accountId, `message-${marker}`, `thread-${marker}`]
  )
  for (const assetId of [workspaceAssetId, attachmentAssetId, sourcedAssetId]) {
    await query(
      `INSERT INTO public.assets (id, tenant_id, owner_id, title, description, original_filename,
         mime, size_bytes, current_version, status)
       VALUES ($1, $2, $3, 'Asset', null, 'asset.txt', 'text/plain', 42, 1, 'uploaded')`,
      [assetId, tenantId, userId]
    )
  }
  await query(
    `INSERT INTO public.email_attachment (tenant_id, user_id, email_message_id, source_provider,
       source_account_id, source_object_id, asset_id)
     VALUES ($1, $2, $3, 'imap', $4, $5, $6)`,
    [tenantId, userId, messageId, accountId, `attachment-${marker}`, attachmentAssetId]
  )
  await query(
    `INSERT INTO public.asset_sources (asset_id, source_provider, source_account_id,
       source_object_id, source_parent_type, source_parent_id)
     VALUES ($1, 'imap', $2, $3, 'email_message', $4)`,
    [sourcedAssetId, accountId, `sourced-${marker}`, messageId]
  )
  // Every legacy knowledge write passes the atomic-unit writer fence; these families stay legacy.
  for (const family of new Set(seeds.map((seed) => seed.entityType))) {
    await query(
      `INSERT INTO public.atomic_unit_projection_writer_control (tenant_id, object_family,
         capability_id, capability_version, stage, decision_id, decision_revision, reason)
       VALUES ($1, $2, $3, '1.0.0', 'legacy_primary', $4, '1', 'KNOWLEDGE_MAIL_SCOPE_TEST_FIXTURE')`,
      [tenantId, family, `atomic-units.compatibility.${family}`, randomUUID()]
    )
  }
  // The writer fence reads its control under the tenant context, as the runtime writes do.
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
    for (const seed of seeds) {
      const id = recordIds.get(seed.key)!
      await client.query(
        `INSERT INTO public.ai_knowledge_record (id, tenant_id, record_type, generation_mode,
           primary_entity_type, primary_entity_id, title, summary_short, summary_long,
           metadata_json, source_hash, is_current)
         VALUES ($1, $2, $3, 'auto', $4, $5, $6, $6, $6, $7::jsonb, $8, true)`,
        [
          id,
          tenantId,
          seed.recordType,
          seed.entityType,
          seed.entityId,
          `${word} ${seed.key}`,
          JSON.stringify(seed.metadata ?? {}),
          `hash-${seed.key}`,
        ]
      )
      await client.query(
        `INSERT INTO public.ai_knowledge_link (id, tenant_id, knowledge_record_id, entity_type,
           entity_id, relation_type, is_primary)
         VALUES ($1, $2, $3, $4, $5, 'primary_scope', true)`,
        [randomUUID(), tenantId, id, seed.entityType, seed.entityId]
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
})

afterAll(async () => {
  try {
    await cleanup()
  } finally {
    await db.destroy()
  }
})

describe('tenant-wide knowledge readers deny mail content (Schema V1)', () => {
  it('historical search preserves all-reference policy and complete results under sara_app', async () => {
    // Issue 2210: compare the complete result against the former correlated all-ref predicate,
    // with both executed through the actual application role and forced tenant RLS.
    const searchWord = `${word}historical`
    const sharedNote = randomUUID(), blockedNote = randomUUID(), missingMail = randomUUID()
    const cases = [
      { key: 'zero', type: null, source: null, allowed: true },
      { key: 'null-id', type: 'note', source: null, allowed: true },
      { key: 'null-type', type: null, source: sharedNote, allowed: true },
      { key: 'empty-id', type: 'note', source: '', allowed: true },
      { key: 'repeated', type: 'note', source: sharedNote, allowed: true },
      { key: 'mail', type: 'email_message', source: messageId, allowed: true },
      { key: 'missing-mail', type: 'email_message', source: missingMail, allowed: false },
      { key: 'empty-mail', type: 'email_message', source: '', allowed: false },
      { key: 'mixed', type: 'note', source: sharedNote, allowed: false },
      { key: 'blocked', type: 'note', source: blockedNote, allowed: false },
    ].map(item => ({ ...item, id: randomUUID() }))
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
      await client.query(`INSERT INTO public.atomic_unit_projection_writer_control
        (tenant_id, object_family, capability_id, capability_version, stage, decision_id, decision_revision, reason)
        VALUES ($1, 'note_summary', 'atomic-units.compatibility.note_summary', '1.0.0',
          'legacy_primary', $2, '1', 'HISTORICAL_POLICY_TEST_FIXTURE')`, [tenantId, randomUUID()])
      await client.query(`INSERT INTO public.object_ref
        (tenant_id, object_type, object_id, source_hash, no_ai_usage)
        VALUES ($1, 'note', $2, 'historical-policy-fixture', true)`, [tenantId, blockedNote])
      for (const item of cases) {
        await client.query(`INSERT INTO public.ai_knowledge_record
          (id, tenant_id, record_type, generation_mode, primary_entity_type, primary_entity_id,
            title, summary_short, source_hash, is_current, generated_at)
          VALUES ($1, $2, $3, 'auto', $4, $5, $6, $6, $7, true, '2026-10-18T00:00:00Z')`,
        [item.id, tenantId, item.type === 'email_message' ? 'email_summary' : 'note_summary',
          item.type, item.source, `${searchWord} ${item.key}`, `fixture-${item.key}`])
        if (item.key === 'repeated' || item.key === 'mixed') {
          await client.query(`INSERT INTO public.ai_knowledge_link
            (id, tenant_id, knowledge_record_id, entity_type, entity_id, relation_type)
            VALUES ($1, $2, $3, 'note', $4, 'supporting_scope')`,
          [randomUUID(), tenantId, item.id, sharedNote])
          await client.query(`INSERT INTO public.ai_knowledge_evidence
            (id, tenant_id, knowledge_record_id, source_entity_type, source_entity_id, evidence_role)
            VALUES ($1, $2, $3, $4, $5, 'supporting')`,
          [randomUUID(), tenantId, item.id, item.key === 'mixed' ? 'email_message' : 'note',
            item.key === 'mixed' ? missingMail : sharedNote])
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }

    const runtimeDb = createTenantContextTestDb()
    try {
      await runWithDatabaseTenantContext({ tenantId, userId, isPlatformAdmin: false }, async () => {
        const identity = await sql<{ role: string; tenant: string; superuser: boolean; bypass: boolean; rls: string }>`
          SELECT current_user AS role, app_current_tenant_id()::text AS tenant,
            rolsuper AS superuser, rolbypassrls AS bypass, current_setting('row_security') AS rls
          FROM pg_roles WHERE rolname = current_user
        `.execute(runtimeDb)
        expect(identity.rows[0]).toEqual({ role: 'sara_app', tenant: tenantId, superuser: false, bypass: false, rls: 'on' })
        let compiled: CompiledQuery | undefined
        const capturedDb = runtimeDb.withPlugin({
          transformQuery(args) {
            const query = runtimeDb.getExecutor().compileQuery(args.node, args.queryId)
            if (query.sql.includes('record_policies AS MATERIALIZED (')) compiled = query
            return args.node
          },
          async transformResult(args) { return args.result },
        })
        const service = new KnowledgeRetrievalService(capturedDb)
        for (const page of [{}, { offset: 1, limit: 2 }]) {
          const actual = await service.searchHistorical({ tenantId, userId, query: searchWord, ...page })
          expect(compiled).toBeDefined()
          const current = compiled!
          // Keep every bound parameter, source policy, projection and ranking expression. Only
          // restore the former per-record NOT EXISTS, providing an independent result oracle.
          const graphStart = current.sql.indexOf('), policy_graph AS MATERIALIZED (')
          const policiesStart = current.sql.indexOf('), source_policies AS MATERIALIZED (', graphStart)
          const graph = current.sql.slice(graphStart, policiesStart)
          const sources = graph.slice(graph.indexOf('CROSS JOIN LATERAL (') + 'CROSS JOIN LATERAL ('.length,
            graph.lastIndexOf(') sources'))
          expect(sources).toContain('ai_knowledge_evidence')
          // The graph also feeds shared source hydration and page disclosure. Retain it while
          // replacing only the record aggregate with the former all-reference predicate.
          let referenceSql = current.sql
          const aggregateStart = referenceSql.indexOf('), record_policies AS MATERIALIZED (')
          const readableStart = referenceSql.indexOf('), readable_records AS MATERIALIZED (', aggregateStart)
          referenceSql = referenceSql.slice(0, aggregateStart) + referenceSql.slice(readableStart)
          referenceSql = referenceSql.replace(/FROM lexical_matches r LEFT JOIN record_policies policy\s+ON policy\.tenant_id = r\.tenant_id AND policy\.record_id = r\.id\s+CROSS JOIN terms/,
            'FROM lexical_matches r CROSS JOIN terms')
            .replace('AND coalesce(policy.allowed, true)', `AND NOT EXISTS (
              SELECT 1 FROM (${sources}) sources LEFT JOIN source_policies policy
                ON policy.tenant_id = r.tenant_id
                AND policy.entity_type IS NOT DISTINCT FROM sources.entity_type
                AND policy.entity_id IS NOT DISTINCT FROM sources.entity_id
              WHERE NOT coalesce(policy.allowed, false))`)
          expect(referenceSql).not.toContain('record_policies')
          const expected = await runtimeDb.executeQuery<any>(CompiledQuery.raw(referenceSql, [...current.parameters]))
          const attribute = (service as unknown as { attributeHistoricalExcerpts: (record: any, messages: any[]) => any })
            .attributeHistoricalExcerpts.bind(service)
          expect(actual).toEqual({
            records: expected.rows.map(row => attribute(row.record, row.source_messages)),
            disclosureReceipts: expected.rows.map(row => row.disclosure_receipt),
            total: Number(expected.rows[0]?.total ?? 0), revision: expected.rows[0]?.revision ?? 'empty',
          })
          expect(actual.total).toBe(cases.filter(item => item.allowed).length)
          if (!('offset' in page)) expect(actual.records.map(row => row.ref).sort()).toEqual(
            cases.filter(item => item.allowed).map(item => `knowledge_record:${item.id}`).sort())
        }
      })
      await runWithDatabaseTenantContext({ tenantId: randomUUID(), userId, isPlatformAdmin: false }, async () => {
        expect(await new KnowledgeRetrievalService(runtimeDb).searchHistorical({ tenantId, userId, query: searchWord }))
          .toEqual({ records: [], disclosureReceipts: [], total: 0, revision: 'empty' })
      })
    } finally { await runtimeDb.destroy() }
  })

  it('getById returns every allowed record and answers every denied one as missing', async () => {
    const service = new KnowledgeRecordService(db)
    for (const id of allowedIds) expect((await service.getById(tenantId, id))?.id).toBe(id)
    for (const id of deniedIds) expect(await service.getById(tenantId, id)).toBeUndefined()
  })

  it('getCurrentByEntity keeps only the aggregates-only contact rollup', async () => {
    const records = await new KnowledgeRecordService(db).getCurrentByEntity(
      tenantId,
      'contact',
      contactId
    )
    expect(records.map((record) => record.id)).toEqual([recordIds.get('aggregate-rollup')])
  })

  it('lexical retrieval returns exactly the allowed records, whatever record types are asked for', async () => {
    const retrieval = new KnowledgeRetrievalService(db)
    const all = await retrieval.retrieve({ tenantId, userId: null, query: word, maxResults: 20 })
    expect(all.results.map((row) => row.knowledgeRecordId).sort()).toEqual([...allowedIds].sort())

    const asked = await retrieval.retrieve({
      tenantId,
      userId: null,
      query: word,
      maxResults: 20,
      recordTypes: [
        'email_summary',
        'thread_summary',
        'cohort_summary',
        'workstream_summary',
        'asset_digest',
      ],
    })
    expect(asked.results.map((row) => row.knowledgeRecordId)).toEqual([
      recordIds.get('workspace-asset'),
    ])
  })

  it('the Start feed shows no denied record', async () => {
    const service = new StartService(db) as unknown as {
      loadRecentLearningsSection(input: {
        tenantId: string
      }): Promise<{ items: Array<{ id: string }> }>
    }
    const { items } = await service.loadRecentLearningsSection({ tenantId })
    // Four allowed records against a LIMIT of five: without the predicate a denied one fills a slot.
    expect(items.map((item) => item.id).sort()).toEqual([...allowedIds].sort())
  })
})
