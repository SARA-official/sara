import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  PreparedObjectReadService,
  type PreparedObjectMailboxAccess,
} from './PreparedObjectReadService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const ASSET = '33333333-3333-4333-8333-333333333333'
const REF = '44444444-4444-4444-8444-444444444444'
const ARTIFACT_SOURCE = 'artifact_render_worker'
const ACCESS: PreparedObjectMailboxAccess = {
  tenantId: TENANT,
  mailboxOwnerUserId: OWNER,
  hasActiveMailbox: true,
}

// This captures actual service statements; it does not execute PostgreSQL authorization or RLS.
function capturingDb(respond: (query: CompiledQuery) => unknown[] = () => []) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: respond(query) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

function expectArtifactScope(query: CompiledQuery, arms: number) {
  expect(query.parameters.filter((value) => value === ARTIFACT_SOURCE)).toHaveLength(arms)
  expect(
    query.sql.match(/NOT EXISTS \(\s+SELECT 1 FROM public\.asset_versions artifact_version/gu)
  ).toHaveLength(arms)
  expect(
    query.sql.match(/NOT EXISTS \(\s+SELECT 1 FROM public\.asset_sources artifact_source/gu)
  ).toHaveLength(arms)
  expect(query.sql).toContain("artifact_source.source_provider = 'sara'")
  expect(query.sql).toContain(
    "split_part(artifact_source.source_object_id, ':', 1) = 'artifact_render'"
  )
  expect(query.parameters).toContain(TENANT)
}

function expectGroupedAssetArms(query: CompiledQuery, alias: string, idColumn: string) {
  const statement = query.sql.replace(/\s+/gu, ' ')
  const type = `"${alias}"."${idColumn === 'object_id' ? 'object_type' : 'target_object_type'}"`
  const objectId = `"${alias}"."${idColumn}"`
  // The generic OR arm must exclude both asset types; each asset arm keeps both guards under AND.
  expect(statement).toContain(
    `(${type} IS NULL OR ${type} NOT IN ('email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version'))`
  )
  const assetArm = statement.slice(statement.indexOf(`(${type} = 'asset' AND`))
  expect(assetArm).toContain(
    `AND NOT EXISTS ( SELECT 1 FROM public.asset_versions artifact_version WHERE artifact_version.asset_id = ${objectId}`
  )
  expect(assetArm).toMatch(
    /artifact_source\.source_object_id, ':', 1\) = 'artifact_render' \)\) OR /u
  )
  const versionArm = statement.slice(statement.indexOf(`(${type} = 'asset_version' AND`))
  expect(versionArm).toContain(
    `AND NOT EXISTS ( SELECT 1 FROM public.asset_versions artifact_version WHERE artifact_version.asset_id = ( SELECT scoped_version.asset_id FROM public.asset_versions scoped_version WHERE scoped_version.id = ${objectId} )`
  )
  expect(versionArm).toContain("= 'artifact_render' )))")
}

describe('PreparedObjectReadService artifact backing scope — compiled statements', () => {
  it.each(['asset', 'asset_version'])(
    'guards public %s resolution by object id and reference',
    async (objectType) => {
      const { db, statements } = capturingDb()
      const service = new PreparedObjectReadService(db)
      await expect(
        service.resolveObjectRef(TENANT, { objectType, objectId: ASSET }, ACCESS)
      ).resolves.toBeUndefined()
      await expect(
        service.resolveObjectRef(TENANT, { objectRefId: REF }, ACCESS)
      ).resolves.toBeUndefined()
      expect(statements).toHaveLength(2)
      for (const statement of statements) {
        expectArtifactScope(statement, 2)
        expectGroupedAssetArms(statement, 'ref', 'object_id')
        expect(statement.parameters).toContain(OWNER)
      }
    }
  )

  it('probes authorized type existence after cheap candidate types instead of authorizing every object', async () => {
    const { db, statements } = capturingDb((query) =>
      query.sql.includes('as "local_authorized"')
        ? [
            { object_type: 'contact', local_ref_id: null },
            { object_type: 'task', local_ref_id: REF },
          ]
        : []
    )
    const result = await new PreparedObjectReadService(db).listWorkbenchObjectTypes(TENANT)
    expect(result.object_types).toEqual(['task'])
    expect(statements).toHaveLength(2)
    const probe = statements[0]!
    expect(probe.sql).toContain('left join lateral')
    expect(probe.sql).toContain('"local_ref"."object_type" !=')
    expect(probe.parameters).toContain('contact')
    expect(probe.sql).toContain("local_ref.source_provider IS DISTINCT FROM 'uconnector'")
    expect(probe.sql).toContain('"local_ref"."deleted_at" is null')
    expect(probe.sql).not.toContain('root_record')
    expect(probe.sql).not.toContain('contact_alias')
    const query = statements[1]!
    expect(query.sql).toContain('"types"."object_type" in (')
    expect(query.parameters).toContain('contact')
    expect(query.sql).toContain('WITH RECURSIVE candidate_types(object_type) AS')
    expect(query.sql).toContain('UNION ALL')
    expect(query.sql).toContain('type_ref.object_type > previous_type.object_type')
    expect(query.sql).toContain('ORDER BY type_ref.object_type LIMIT 1')
    expect(query.sql).not.toContain('select distinct')
    expect(query.sql).toContain('inner join lateral')
    expect(query.sql).toContain('"ref"."object_type" = "types"."object_type"')
    expect(query.sql).toContain('type_ref.deleted_at IS NULL')
    expect(query.sql).toContain('"ref"."deleted_at" is null')
    expect(query.sql.match(/WITH RECURSIVE contact_alias/gu)).toHaveLength(1)
    expect(query.sql.indexOf('public.uconnector_record AS root_record')).toBeGreaterThan(
      query.sql.indexOf('inner join lateral')
    )
    expect(query.parameters).toContain(1)
  })

  it('authorizes only the candidate page before returning public workbench results', async () => {
    const { db, statements } = capturingDb((query) =>
      query.sql.includes('as "candidate"')
        ? [{ id: REF, object_type: 'asset', cursor_updated_at: '2026-10-27 10:00:00.123456+00' }]
        : []
    )
    const result = await new PreparedObjectReadService(db).listWorkbenchObjects(
      TENANT,
      { limit: 10 },
      ACCESS
    )
    expect(result.objects).toEqual([])
    expect(statements).toHaveLength(2)
    expect(statements[0]!.sql).not.toContain('projection_payload')
    expect(statements[0]!.sql).not.toContain('artifact_version')
    expect(statements[0]!.parameters).toContain(50)
    expectArtifactScope(statements[1]!, 1)
    const assetScope = statements[1]!.sql.replace(/\s+/gu, ' ')
    expect(assetScope).toContain(`"ref"."object_type" IN ('asset')`)
    expect(assetScope).toContain(
      `("ref"."object_type" IS NULL OR "ref"."object_type" NOT IN ('email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version'))`
    )
    expect(assetScope).toContain(`("ref"."object_type" = 'asset' AND`)
    expect(assetScope).toContain(
      `AND NOT EXISTS ( SELECT 1 FROM public.asset_versions artifact_version WHERE artifact_version.asset_id = "ref"."object_id"`
    )
    expect(assetScope).not.toContain(`("ref"."object_type" = 'asset_version' AND`)
    expect(assetScope).toContain('public.uconnector_record AS root_record')
    expect(statements[1]!.sql).toContain('"ref"."id" in (')
    expect(statements[1]!.parameters).toContain(REF)
  })

  it('continues past a wholly hidden candidate page to fill the visible page and has_more', async () => {
    let candidatePage = 0
    let authorizedPage = 0
    const first = Array.from({ length: 50 }, (_, i) => ({
      id: `hidden-${i}`,
      object_type: 'task',
      cursor_updated_at: '2026-10-27 10:00:00.123456+00',
    }))
    const second = ['visible-1', 'visible-2', 'visible-3'].map((id) => ({
      id,
      object_type: 'task',
      cursor_updated_at: '2026-10-27 09:00:00.123455+00',
    }))
    const { db, statements } = capturingDb((query) => {
      if (query.sql.includes('as "candidate"')) return candidatePage++ === 0 ? first : second
      return authorizedPage++ === 0
        ? []
        : second.map(({ id }) => ({ object_ref_id: id, object_type: 'task', object_id: id }))
    })
    const result = await new PreparedObjectReadService(db).listWorkbenchObjects(
      TENANT,
      { limit: 2 },
      ACCESS
    )
    expect(result.objects.map((row) => row.object_ref_id)).toEqual(['visible-1', 'visible-2'])
    expect(result.paging.has_more).toBe(true)
    expect(statements).toHaveLength(4)
    expect(statements[2]!.sql).toContain('(candidate.updated_at, candidate.id) <')
    expect(statements[2]!.parameters).toContain('2026-10-27 10:00:00.123456+00')
    expect(statements[2]!.parameters).toContain('hidden-49')
    expect(statements[3]!.sql).toContain('"ref"."object_type" in (')
    expect(statements[3]!.parameters).toContain('task')
    expect(statements[3]!.sql).toContain('public.uconnector_record AS root_record')
    expect(statements[3]!.sql).toContain(`"ref"."object_type" IN ('task')`)
    expect(statements[3]!.sql).not.toContain('contact_alias')
    expect(statements[3]!.parameters).not.toContain(ARTIFACT_SOURCE)
    expect(statements[3]!.sql).not.toContain('artifact_version')
    expect(statements[3]!.sql).not.toContain('artifact_source')
  })

  it('applies the visible offset after source authorization and derived filters', async () => {
    let candidatePage = 0
    const candidates = Array.from({ length: 50 }, (_, i) => ({
      id: `candidate-${i}`,
      object_type: 'task',
      cursor_updated_at: '2026-10-27 10:00:00.123456+00',
    }))
    const { db } = capturingDb((query) => {
      if (query.sql.includes('as "candidate"')) return candidatePage++ === 0 ? candidates : []
      return [
        { object_ref_id: 'excluded-by-detail', metadata_detail_required: false },
        { object_ref_id: 'offset-visible', metadata_detail_required: true },
        { object_ref_id: 'result-visible', metadata_detail_required: true },
      ]
    })
    const result = await new PreparedObjectReadService(db).listWorkbenchObjects(
      TENANT,
      { limit: 1, offset: 1, detailRequired: true },
      ACCESS
    )
    expect(result.objects.map((row) => row.object_ref_id)).toEqual(['result-visible'])
    expect(result.paging.has_more).toBe(false)
  })

  it('uses exact UUID candidates without a textual UUID or document scan', async () => {
    const { db, statements } = capturingDb()
    await new PreparedObjectReadService(db).listWorkbenchObjects(TENANT, { query: REF }, ACCESS)
    expect(statements).toHaveLength(1)
    expect(statements[0]!.sql).toContain('"candidate"."id" =')
    expect(statements[0]!.sql).toContain('"candidate"."object_id" =')
    expect(statements[0]!.sql).not.toContain('ilike')
    expect(statements[0]!.sql).not.toContain('asset_text')
  })

  it('searches document contents in the candidate query while keeping contact lookup separate', async () => {
    const { db, statements } = capturingDb()
    const service = new PreparedObjectReadService(db)
    await service.listWorkbenchObjects(TENANT, { query: 'report' }, ACCESS)
    expect(statements[0]!.sql).toContain('"text"."text_plain" ilike')
    expect(statements[0]!.sql).toContain('"prepared_object_metadata"')
    expect(statements[0]!.sql).not.toContain('projection_payload')
    await service.listWorkbenchObjects(TENANT, { objectType: 'contact', query: 'Lucas' }, ACCESS)
    expect(statements[1]!.sql).not.toContain('asset_text')
    expect(statements[1]!.sql).toContain('"contact" as "contact_match"')
    expect(statements[1]!.sql).toContain('contact_merge_redirect')
    expect(statements[1]!.parameters).toContain('%Lucas%')
  })

  it('keeps canonical source gates once and omits irrelevant mailbox arms for a fixed contact type', async () => {
    const { db, statements } = capturingDb((query) =>
      query.sql.includes('as "candidate"')
        ? [{ id: REF, object_type: 'contact', cursor_updated_at: '2026-10-27 10:00:00.123456+00' }]
        : []
    )
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: OWNER }, () =>
      new PreparedObjectReadService(db).listWorkbenchObjects(
        TENANT,
        { objectType: 'contact', query: 'Lucas' },
        ACCESS
      )
    )
    const enrichment = statements[1]!
    expect(enrichment.sql).toContain('"ref"."object_type" =')
    expect(enrichment.parameters).toContain('contact')
    expect(enrichment.sql.match(/WITH RECURSIVE contact_alias/gu)).toHaveLength(1)
    expect(enrichment.sql.match(/public.uconnector_record AS root_record/gu)).toHaveLength(1)
    expect(enrichment.sql).not.toContain('owned_source')
    expect(enrichment.sql).not.toContain('artifact_version')
    expect(enrichment.sql).not.toContain('mail_attachment')
  })

  it('retains both original source principal gates when mailbox and tenant principals differ', async () => {
    const { db, statements } = capturingDb((query) =>
      query.sql.includes('as "candidate"')
        ? [{ id: REF, object_type: 'contact', cursor_updated_at: '2026-10-27 10:00:00.123456+00' }]
        : []
    )
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: ASSET }, () =>
      new PreparedObjectReadService(db).listWorkbenchObjects(
        TENANT,
        { objectType: 'contact' },
        ACCESS
      )
    )
    const enrichment = statements[1]!
    expect(enrichment.parameters).toContain(ASSET)
    expect(enrichment.parameters).toContain(OWNER)
    expect(enrichment.sql.match(/WITH RECURSIVE contact_alias/gu)).toHaveLength(2)
    expect(enrichment.sql).toContain(`"ref"."object_type" IN ('contact')`)
    expect(enrichment.sql.match(/public.uconnector_record AS root_record/gu)).toHaveLength(2)
    expect(enrichment.parameters).not.toContain(ARTIFACT_SOURCE)
    expect(enrichment.sql).not.toContain('artifact_version')
    expect(enrichment.sql).not.toContain('artifact_source')
    expect(enrichment.sql).not.toContain('owned_source')
  })

  it('uses an authorized canonical picker title without exposing blocked names or stale metadata', async () => {
    const { db } = capturingDb((query) =>
      query.sql.includes('as "candidate"')
        ? [{ id: REF, object_type: 'contact', cursor_updated_at: '2026-10-27 10:00:00.123456+00' }]
        : [
            {
              object_ref_id: 'contact',
              canonical_title: 'Linus Schreiter',
              metadata_title: 'stale title',
            },
            { object_ref_id: 'blocked', canonical_title: 'Hidden name', no_ai_usage: true },
          ]
    )
    const result = await new PreparedObjectReadService(db).listWorkbenchObjects(TENANT, {}, ACCESS)
    expect(result.objects.map(({ title }) => title)).toEqual(['Linus Schreiter', null])
  })

  it('stops before enrichment when the request is aborted during candidate selection', async () => {
    const abort = new AbortController()
    const { db, statements } = capturingDb(() => {
      abort.abort()
      return [{ id: REF, object_type: 'asset', cursor_updated_at: '2026-10-27 10:00:00.123456+00' }]
    })
    await expect(
      new PreparedObjectReadService(db).listWorkbenchObjects(TENANT, {}, ACCESS, abort.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(statements).toHaveLength(1)
  })

  it('guards both declared relation targets and their resolved object references', async () => {
    const { db, statements } = capturingDb()
    await new PreparedObjectReadService(db).listRelationCandidates(TENANT, REF, 10, ACCESS)
    expect(statements).toHaveLength(1)
    const query = statements[0]!
    expectArtifactScope(query, 4)
    expectGroupedAssetArms(query, 'prepared_object_relation_candidate', 'target_object_id')
    expectGroupedAssetArms(query, 'target_ref', 'object_id')
    expect(query.sql).toContain(
      'AND NOT EXISTS (\n    SELECT 1\n    FROM public.object_ref target_ref'
    )
    expect(query.sql).toContain('AND NOT (')
    expect(query.sql.indexOf('public.asset_versions artifact_version')).toBeLessThan(
      query.sql.lastIndexOf('limit')
    )
  })

  it('returns no document or extraction attempts when the direct text scope resolves no asset', async () => {
    const privateTextRow = { asset_id: ASSET, asset_version_id: REF, text_plain: 'private text' }
    const { db, statements } = capturingDb((query) =>
      query.parameters.includes(ARTIFACT_SOURCE) ? [] : [privateTextRow]
    )
    await expect(
      new PreparedObjectReadService(db).getAssetDocumentText(TENANT, ASSET)
    ).resolves.toBeNull()
    expect(statements).toHaveLength(1)
    expectArtifactScope(statements[0]!, 1)
    expect(statements[0]!.sql).toContain('artifact_version.asset_id = "asset"."id"')
    expect(statements[0]!.sql).toContain('artifact_source.asset_id = "asset"."id"')
    expect(statements[0]!.sql).not.toContain('asset_text_extraction_attempt')
  })

  it('keeps ordinary unscoped internal resolution and list reads without the artifact fence', async () => {
    const ordinary = {
      id: REF,
      object_ref_id: REF,
      tenant_id: TENANT,
      object_type: 'asset',
      object_id: ASSET,
    }
    const { db, statements } = capturingDb(() => [ordinary])
    const service = new PreparedObjectReadService(db)
    await expect(
      service.resolveObjectRef(TENANT, { objectType: 'asset', objectId: ASSET })
    ).resolves.toMatchObject(ordinary)
    const page = await service.listWorkbenchObjects(TENANT, { objectType: 'asset' })
    expect(page.objects).toHaveLength(1)
    for (const statement of statements) {
      expect(statement.parameters).toContain(TENANT)
      expect(statement.parameters).not.toContain(ARTIFACT_SOURCE)
      expect(statement.sql).not.toContain('artifact_version')
      expect(statement.sql).not.toContain('artifact_source')
    }
  })
})
