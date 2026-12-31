import { randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { readCurrentProjectionEvidencePage } from './atomicUnitProjectionEvidence'
import { readProjectionLineagePage, wikiRecordVisibleToActor, withKnowledgeProjectionHint } from './atomicUnitProjectionLineage'

const db = createTestDb()
const tenantId = randomUUID(), owner = randomUUID(), thread = randomUUID()
const subject = randomUUID(), note = randomUUID(), unit = randomUUID(), privateUnit = randomUUID()
const projectionId = randomUUID(), other = randomUUID(), empty = randomUUID()
const input = { tenantId, projectionId, objectRefId: subject }
const initiative = randomUUID(), virtual = randomUUID(), mixed = randomUUID(), mixedVirtual = randomUUID()
const extra = randomUUID(), incomplete = randomUUID()
const computed = '12345678-1234-5123-8123-123456789abc'
const evidence = Array.from({ length: 101 }, () => randomUUID()).sort()

beforeAll(async () => {
  await ensureTenant(db, tenantId)
  await sql`INSERT INTO auth.users (id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES (${owner},'authenticated','authenticated',${owner + '@example.test'},'x','{}','{}',now(),now())`.execute(db)
  await sql`INSERT INTO public.chat_threads (id,tenant_id,owner_user_id,visibility,title)
    VALUES (${thread},${tenantId},${owner},'private','TEST lineage')`.execute(db)
  await sql`INSERT INTO public.object_ref (id,tenant_id,object_type,object_id,source_kind,source_hash)
    SELECT id, ${tenantId}::uuid, 'contact', gen_random_uuid(), 'system_created', repeat('a',64)
    FROM unnest(${[subject, ...evidence]}::uuid[]) id
    UNION ALL SELECT ${initiative}::uuid,${tenantId}::uuid,'initiative',gen_random_uuid(),'system_created',repeat('c',64)
    UNION ALL SELECT ${note}::uuid, ${tenantId}::uuid, 'chat_thread', ${thread}::uuid, 'user_created', repeat('b',64)`.execute(db)
  await sql`INSERT INTO public.atomic_unit
    (id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
     value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,semantic_fingerprint,
     canonical_meaning_hash,fingerprint_contract_version,creation_origin_kind,creation_origin_ref,
     creation_operation_id,sensitivity,retention_class)
    SELECT id,${tenantId}::uuid,ref,ref,'fact',label,3,'string','{"type":"string","value":"test"}',1,'{}',
      now(),sha256(uuid_send(id)),sha256(uuid_send(id)),1,'candidate',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory'
    FROM (VALUES (${unit}::uuid,${subject}::uuid,'chat.source_fact'),
                 (${privateUnit}::uuid,${note}::uuid,'sara.chat_note')) t(id,ref,label)`.execute(db)
  await sql`INSERT INTO public.atomic_unit_evidence
    (tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
     evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
    SELECT ${tenantId}::uuid,${unit}::uuid,id,'1',sha256(uuid_send(id)),'whole_object','{}','supporting','scope',
      'internal','source_explicit',now(),sha256(uuid_send(id)),gen_random_uuid()
    FROM unnest(${evidence}::uuid[]) id`.execute(db)
  // Same reference, different revision. Both tuples must survive UNION and pagination.
  await sql`INSERT INTO public.atomic_unit_derivation_source
    (tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,
     sensitivity,origin_operation_id,canonical_address_hash)
    SELECT ${tenantId}::uuid,${unit}::uuid,id,'2',sha256(uuid_send(id)),'derivation',now(),
      'internal',gen_random_uuid(),sha256(uuid_send(id)) FROM unnest(${evidence.slice(0, 1)}::uuid[]) id`.execute(db)
  const pages = [
    { id: projectionId, units: [unit] }, { id: other, units: [privateUnit] }, { id: empty, units: [] },
    { id: mixed, units: [unit, privateUnit] }, { id: virtual, units: [computed] },
    { id: mixedVirtual, units: [computed, privateUnit] },
    { id: extra, units: [] }, { id: incomplete, units: [] },
  ].map(({ id, units }) => ({
    id, ref: units.includes(computed) ? initiative : subject,
    lineage: units.map(unit_id => ({ unit_id })),
    // Count before admission can exceed the number of virtual units actually selected.
    coverage: id === extra || id === incomplete ? { unit_count: 1 } : units.includes(computed) ? { virtual_sources: [{
      status: 'read', object_type: 'initiative', provider_key: 'virtual_unit.initiative.v1', unit_count: 2,
    }] } : {},
  }))
  await sql`INSERT INTO public.object_projection
    (id,tenant_id,object_ref_id,projection_type,language,content_schema,content_json,projection_identity_hash,
     unit_set_hash,coverage_hash,source_set_hash,evidence_set_hash,coverage_json,omissions_json,contradictions_json,
     staleness_json,source_lineage_json,selection_revision,label_registry_version,renderer_version,sensitivity,
     generation_operation_id,writer_decision_id,writer_decision_revision,record_type)
    SELECT id,${tenantId}::uuid,ref,'object_wiki','de','test','{}',h,h,h,h,h,coverage,'{}','[]','{}',lineage,
      '1','1','1','internal',gen_random_uuid(),gen_random_uuid(),'1','object_wiki'
    FROM (SELECT *,sha256(uuid_send(id)) h FROM jsonb_to_recordset(${JSON.stringify(pages)}::jsonb)
      AS page(id uuid,ref uuid,coverage jsonb,lineage jsonb)) p`.execute(db)
  await sql`INSERT INTO public.object_projection_unit
    (tenant_id,projection_id,unit_id,section_key,rank,inclusion_reason,semantic_fingerprint,source_set_hash,evidence_set_hash)
    SELECT ${tenantId}::uuid,p,u,'test',rank,'test',sha256(uuid_send(u)),sha256(uuid_send(u)),sha256(uuid_send(u))
    FROM (VALUES (${projectionId}::uuid,${unit}::uuid,1), (${other}::uuid,${privateUnit}::uuid,1),
      (${mixed}::uuid,${unit}::uuid,1), (${mixed}::uuid,${privateUnit}::uuid,2),
      (${mixedVirtual}::uuid,${privateUnit}::uuid,1), (${extra}::uuid,${unit}::uuid,1),
      (${incomplete}::uuid,${privateUnit}::uuid,1)) t(p,u,rank)`.execute(db)
})
afterAll(() => db.destroy())

const asReader = (work: (trx: Transaction<Database>) => Promise<void>, actor: string = owner, tenant: string = tenantId) =>
  db.transaction().execute(async trx => {
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    await sql`SELECT set_config('app.tenant_id',${tenant},true), set_config('app.user_id',${actor},true),
      set_config('app.is_platform_admin','false',true), set_config('app.tenant_role','user',true)`.execute(trx)
    await work(trx)
  })

async function visible(trx: Transaction<Database>, hint: string) {
  await sql`SELECT set_config('app.knowledge_projection_id',${hint},true)`.execute(trx)
  return (await sql<{ projection_id: string }>`SELECT projection_id FROM public.object_projection_unit
    WHERE tenant_id=${tenantId}::uuid AND projection_id IN (${projectionId}::uuid,${other}::uuid) ORDER BY projection_id`.execute(trx)).rows.map(x => x.projection_id)
}

it('keeps unhinted and unrelated rows, private parent checks, tenant boundaries and continuation', async () => {
  await asReader(async trx => {
    for (const hint of ['', projectionId, other, randomUUID(), 'invalid']) {
      expect(await visible(trx, hint)).toEqual([projectionId, other].sort())
    }
    const [first, independent] = await Promise.all([
      readProjectionLineagePage(trx, input),
      readProjectionLineagePage(trx, { ...input, projectionId: other }),
    ])
    expect(independent.rows).toEqual([{ source_ref_id: null, source_version: null, source_hash: null }])
    expect(first.rows).toHaveLength(100)
    expect(first.next).toBeTruthy()
    const last = await readProjectionLineagePage(trx, input, first.next)
    expect(last.next).toBeNull()
    expect([...first.rows, ...last.rows].map(x => [x.source_ref_id, x.source_version]))
      .toEqual([[evidence[0], '1'], [evidence[0], '2'], ...evidence.slice(1).map(id => [id, '1'])])
    await expect(readProjectionLineagePage(trx, input, 'invalid')).rejects.toThrow('Invalid keyset continuation')
    const setting = await sql<{ hint: string }>`SELECT current_setting('app.knowledge_projection_id') hint`.execute(trx)
    expect(setting.rows[0]!.hint).toBe('invalid')
  })
  await asReader(async trx => {
    for (const hint of ['', other, projectionId]) expect(await visible(trx, hint)).toEqual([projectionId])
    expect((await readProjectionLineagePage(trx, { ...input, projectionId: other })).rows).toEqual([])
  }, randomUUID())
  await asReader(async trx => {
    expect(await visible(trx, projectionId)).toEqual([])
    expect((await readProjectionLineagePage(trx, input)).rows).toEqual([])
  }, owner, randomUUID())
})

it('distinguishes a visible empty projection from an absent or mismatched parent', () =>
  asReader(async trx => {
    const page = { tenantId, projectionId: empty, objectRefId: subject }
    expect((await readProjectionLineagePage(trx, page)).rows).toEqual([])
    expect((await readProjectionLineagePage(trx, page)).admitted).toBe(true)
    expect((await readProjectionLineagePage(trx, { ...page, objectRefId: evidence[0]! })).admitted).toBe(false)
    expect((await readProjectionLineagePage(trx, { ...page, projectionId: randomUUID() })).admitted).toBe(false)
  }))

it('requires every stored unit on every page, even beside virtual initiative units', async () => {
  const page = { ...input, projectionId: mixed }
  const computedPage = { ...input, projectionId: mixedVirtual, objectRefId: initiative }
  let cursor: string | null = null
  await asReader(async trx => {
    const first = await readProjectionLineagePage(trx, page)
    expect(first.rows).toHaveLength(100)
    expect(first.next).toBeTruthy()
    cursor = first.next
    expect((await readProjectionLineagePage(trx, page, cursor)).admitted).toBe(true)
    expect((await readProjectionLineagePage(trx, computedPage)).admitted).toBe(true)
  })
  await asReader(async trx => {
    for (const request of [{ ...input, projectionId: other }, page, computedPage]) {
      expect(await readProjectionLineagePage(trx, request)).toEqual({ admitted: false, rows: [], next: null })
    }
    expect((await readProjectionLineagePage(trx, page, cursor)).admitted).toBe(false)
    expect(await readProjectionLineagePage(trx, { ...computedPage, projectionId: virtual }))
      .toEqual({ admitted: true, rows: [], next: null })
  }, randomUUID())
})

it('compares the selected compatibility evidence reader over every page', async () => {
  await asReader(async trx => {
    const collect = async (executor?: import('kysely').QueryExecutor) => {
      const rows = []
      let after: string | null = null
      do {
        const page = await readCurrentProjectionEvidencePage(
          trx, { tenantId }, { projection_row_id: projectionId }, after, executor
        )
        rows.push(...page.rows)
        after = page.next
      } while (after)
      return rows
    }
    const unhinted = await collect()
    const hinted = await withKnowledgeProjectionHint(trx, tenantId, projectionId, executor => collect(executor))
    expect(unhinted).toHaveLength(101)
    expect(hinted).toEqual(unhinted)
    expect(hinted.map(row => [row.unit_id, row.sort_hash, row.sort_id]))
      .toEqual([...hinted].sort((a, b) => `${a.unit_id}:${a.sort_hash}:${a.sort_id}`.localeCompare(`${b.unit_id}:${b.sort_hash}:${b.sort_id}`))
        .map(row => [row.unit_id, row.sort_hash, row.sort_id]))
  })
})

it('evaluates the cache visibility expression for the actual reader before decoding', async () => {
  // A declared count without a complete manifest cannot certify cached content.
  // The actual link reader still consults every authorized link in that case.
  const cached = async (trx: Transaction<Database>) => {
    const { rows } = await sql<{id: string, allowed: boolean}>`
      SELECT projection.id, ${wikiRecordVisibleToActor} AS allowed FROM public.object_projection projection
      WHERE projection.tenant_id = ${tenantId}::uuid
    `.execute(trx)
    return rows.filter(r => r.allowed).map(r => r.id).sort()
  }
  await asReader(async trx => {
    expect(await cached(trx)).toEqual([projectionId, other, mixed, empty, virtual, mixedVirtual].sort())
  })
  await asReader(async trx => {
    expect(await cached(trx)).toEqual([projectionId, empty, virtual].sort())
  }, randomUUID())
})

it('scopes edges to actual links, including extras, and restores every caller hint', async () => {
  await asReader(async trx => {
    const ids = `{${randomUUID()}}`
    await sql`SELECT set_config('app.knowledge_projection_id',${other},true),
      set_config('app.atomic_unit_visibility_mode','point',true),
      set_config('app.knowledge_candidate_ids',${ids},true),
      set_config('app.knowledge_edge_scope','search',true)`.execute(trx)
    const hints = () => sql`SELECT current_setting('app.knowledge_projection_id') AS projection,
      current_setting('app.atomic_unit_visibility_mode') AS mode,
      current_setting('app.knowledge_candidate_ids') AS ids,
      current_setting('app.knowledge_edge_scope') AS edges`.execute(trx).then(result => result.rows)
    const prior = await hints()
    const first = await readProjectionLineagePage(trx, { ...input, projectionId: extra })
    expect(first.rows).toHaveLength(100)
    expect(await hints()).toEqual(prior)
    expect((await readProjectionLineagePage(trx, { ...input, projectionId: extra }, first.next)).rows).toHaveLength(2)
    expect((await readProjectionLineagePage(trx, { ...input, projectionId: incomplete })).admitted).toBe(true)
    await expect(readProjectionLineagePage(trx, input, 'invalid')).rejects.toThrow('Invalid keyset continuation')
    expect(await hints()).toEqual(prior)
  })
  await asReader(async trx => {
    expect((await readProjectionLineagePage(trx, { ...input, projectionId: incomplete })).admitted).toBe(false)
  }, randomUUID())
})

it('restores previously unset GUCs and withholds results when restoration follows a failed read', async () => {
  await asReader(async trx => {
    await sql.raw('RESET app.knowledge_projection_id').execute(trx)
    await sql.raw('RESET app.atomic_unit_visibility_mode').execute(trx)
    await sql.raw('RESET app.knowledge_candidate_ids').execute(trx)
    await sql.raw('RESET app.knowledge_edge_scope').execute(trx)
    const readSettings = () => sql<{ id: string | null; mode: string | null; ids: string | null; edges: string | null }>`
      SELECT current_setting('app.knowledge_projection_id', true) AS id,
             current_setting('app.atomic_unit_visibility_mode', true) AS mode,
             current_setting('app.knowledge_candidate_ids', true) AS ids,
             current_setting('app.knowledge_edge_scope', true) AS edges`.execute(trx)
    const before = (await readSettings()).rows
    await expect(withKnowledgeProjectionHint(trx, tenantId, projectionId, async () => 'complete')).resolves.toBe('complete')
    expect(await readSettings()).toEqual({ rows: before })
  })

  await asReader(async trx => {
    const readHint = (projection: string) => withKnowledgeProjectionHint(trx, tenantId, projection, async executor => {
      const session = { getExecutor: () => executor }
      await sql`SELECT pg_sleep(0.01)`.execute(session)
      const { rows } = await sql<{ id: string }>`SELECT current_setting('app.knowledge_projection_id') AS id`.execute(session)
      return rows[0]?.id
    })
    const results = await Promise.all([readHint(projectionId), readHint(other)])
    expect(results).toEqual([projectionId, other])

    await sql`SELECT set_config('app.knowledge_projection_id', ${empty}, true)`.execute(trx)
    await withKnowledgeProjectionHint(trx, tenantId, projectionId, async executor => {
      const session = { getExecutor: () => executor }
      await expect((async () => {
        const { rows } = await sql<{ id: string }>`SELECT current_setting('app.knowledge_projection_id') AS id`.execute(session)
        expect(rows[0]?.id).toBe(projectionId)
        throw new Error('injected nested reader error')
      })()).rejects.toThrow('injected nested reader error')
      const { rows } = await sql<{ id: string }>`SELECT current_setting('app.knowledge_projection_id') AS id`.execute(session)
      expect(rows[0]?.id).toBe(projectionId)
    })
    const { rows } = await sql<{ id: string }>`SELECT current_setting('app.knowledge_projection_id') AS id`.execute(trx)
    expect(rows[0]?.id).toBe(empty)
  })

  await asReader(async trx => {
    let failure: unknown
    try {
      await withKnowledgeProjectionHint(trx, tenantId, projectionId, executor =>
        sql`SELECT 1 / 0`.execute({ getExecutor: () => executor })
      )
    } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(2)
    expect((failure as AggregateError).errors[0]).toMatchObject({ code: '22012' })
    expect((failure as AggregateError).errors[1]).toMatchObject({ code: '25P02' })
    await expect(sql`SELECT 1`.execute(trx)).rejects.toMatchObject({ code: '25P02' })
  })
})

it('restores over the reserved connection when a plugin would reject Kysely restore dispatch', async () => {
  const table = `projection_restore_abort_${randomUUID().replaceAll('-', '')}`
  await sql.raw(`CREATE TABLE public.${table} (id integer NOT NULL)`).execute(db)
  await sql.raw(`GRANT INSERT, SELECT ON public.${table} TO sara_app`).execute(db)
  try {
    await asReader(async trx => {
      await sql.raw(`INSERT INTO public.${table} VALUES (1)`).execute(trx)
      await sql`SELECT set_config('app.knowledge_projection_id', ${other}, true),
        set_config('app.atomic_unit_visibility_mode', 'point', true),
        set_config('app.knowledge_candidate_ids', '{}', true),
        set_config('app.knowledge_edge_scope', 'search', true)`.execute(trx)
      let failRestore = true
      const injected = trx.withPlugin({
        transformQuery({ node }) {
          const fragments = (node as { sqlFragments?: readonly string[] }).sqlFragments
          if (failRestore && fragments?.[0]?.startsWith('SELECT set_config')) {
            failRestore = false
            throw new Error('injected pre-dispatch restore failure')
          }
          return node
        },
        async transformResult({ result }) { return result },
      })
      await expect(withKnowledgeProjectionHint(injected, tenantId, projectionId, async () => 'complete'))
        .resolves.toBe('complete')
      expect(failRestore).toBe(true)
      const { rows } = await sql<{ id: string }>`SELECT current_setting('app.knowledge_projection_id') AS id`.execute(trx)
      expect(rows[0]?.id).toBe(other)
    })
    const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS count FROM ${sql.raw(`public.${table}`)}`.execute(db)
    expect(rows[0]?.count).toBe(1)
  } finally {
    await sql.raw(`DROP TABLE public.${table}`).execute(db)
  }
})

it('rechecks evidence beyond page one after revocation, including within a borrowed transaction', async () => {
  await asReader(async trx => {
    const first = await readProjectionLineagePage(trx, input)
    expect(first.rows).toHaveLength(100)
    for (const change of [{ no_ai_usage: true }, { no_ai_usage: false, deleted_at: new Date() }]) {
      await db.updateTable('object_ref').set(change).where('id', '=', evidence.at(-1)!).execute()
      for (const hint of ['', projectionId, other]) expect(await visible(trx, hint)).toEqual([other])
      expect((await readProjectionLineagePage(trx, input)).rows).toEqual([])
      expect((await readProjectionLineagePage(trx, input, first.next)).rows).toEqual([])
      expect((await readProjectionLineagePage(trx, input)).admitted).toBe(false)
    }
  })
})
