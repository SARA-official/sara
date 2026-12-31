import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import {
  InvalidPluginListCursorError,
  PluginCatalogListing,
  type PluginCatalogListingOptions,
} from './listing'
import {
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  resolvePluginKeyDeployment,
  type PluginKeyDeployment,
  type TrustedPublisherKey,
} from './trusted-publisher-keys'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
/** The publisher of the committed dev-preview-only key. */
const DEV_PREVIEW_PUBLISHER = 'sara-dev-preview-only'

function catalogRow(slug: string, id: string, publisher: string = DEV_PREVIEW_PUBLISHER) {
  return {
    catalog_id: id,
    catalog_slug: slug,
    catalog_name: slug,
    catalog_description: null,
    catalog_publisher: publisher,
    catalog_trust_level: 'internal',
    catalog_status: 'active',
    installation_id: null,
    installation_state: null,
    disabled_reason: null,
    disabled_at: null,
    uninstall_requested_at: null,
    uninstalled_at: null,
    publication_generation: null,
    publication_activated_at: null,
    release_id: null,
    release_status: null,
    version: null,
    api_version: null,
    released_at: null,
  }
}

function recordingDb(rows: unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by plugin listing')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

/** A listing on dev-preview with the committed reviewed keys, unless overridden. */
function listingOn(
  db: Kysely<Database>,
  deployment: PluginKeyDeployment | null = 'dev-preview',
  options: PluginCatalogListingOptions = {}
) {
  return new PluginCatalogListing(db, { readDeployment: () => deployment, ...options })
}

describe('PluginCatalogListing', () => {
  it('uses tenant-scoped joins, stable ordering, and limit-plus-one pagination', async () => {
    const rows = [
      catalogRow('alpha', '00000000-0000-4000-8000-000000000010'),
      catalogRow('beta', '00000000-0000-4000-8000-000000000011'),
    ]
    const { db, queries } = recordingDb(rows)

    const page = await listingOn(db).list({ tenantId: TENANT_ID, limit: 1 })

    expect(page.items.map((item) => item.slug)).toEqual(['alpha'])
    expect(page.page.next_cursor).not.toBeNull()
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('installation.tenant_id = $1::uuid')
    expect(queries[0]!.sql).toContain('ORDER BY catalog.slug ASC, catalog.id ASC')
    expect(queries[0]!.parameters).toEqual([
      TENANT_ID,
      [DEV_PREVIEW_PUBLISHER],
      null,
      null,
      null,
      2,
    ])
    const selectedColumns = queries[0]!.sql.split(/\bFROM\b/iu)[0]!
    expect(selectedColumns).not.toMatch(
      /storage_schema|storage_role|signature|bundle_ref|bundle_sha256|ui_content_sha256|validation_report_json|created_by_actor_id/
    )
  })

  it('round-trips the opaque cursor into the strict tuple predicate', async () => {
    const first = recordingDb([
      catalogRow('alpha', '00000000-0000-4000-8000-000000000010'),
      catalogRow('beta', '00000000-0000-4000-8000-000000000011'),
    ])
    const page = await listingOn(first.db).list({ tenantId: TENANT_ID, limit: 1 })
    const second = recordingDb([])

    await listingOn(second.db).list({
      tenantId: TENANT_ID,
      limit: 1,
      cursor: page.page.next_cursor!,
    })

    expect(second.queries[0]!.parameters).toEqual([
      TENANT_ID,
      [DEV_PREVIEW_PUBLISHER],
      'alpha',
      'alpha',
      '00000000-0000-4000-8000-000000000010',
      2,
    ])
  })

  it('rejects malformed cursors before querying', async () => {
    const { db, queries } = recordingDb([])

    await expect(
      listingOn(db).list({ tenantId: TENANT_ID, limit: 10, cursor: 'not-json' })
    ).rejects.toBeInstanceOf(InvalidPluginListCursorError)
    expect(queries).toHaveLength(0)
  })

  it('fails closed on partial publication state', async () => {
    const row = {
      ...catalogRow('alpha', '00000000-0000-4000-8000-000000000010'),
      installation_id: '00000000-0000-4000-8000-000000000020',
      installation_state: 'active',
      publication_generation: '1',
    }
    const { db } = recordingDb([row])

    await expect(listingOn(db).list({ tenantId: TENANT_ID, limit: 10 })).rejects.toThrow(
      'incomplete publication state'
    )
  })

  it.each([
    ['disabled_reason', 'private reason'],
    ['disabled_at', new Date('2026-09-25T10:00:00.000Z')],
    ['uninstall_requested_at', new Date('2026-09-25T10:00:00.000Z')],
    ['uninstalled_at', new Date('2026-09-25T10:00:00.000Z')],
  ])('fails closed when %s exists without an installation identity', async (field, value) => {
    const row = {
      ...catalogRow('alpha', '00000000-0000-4000-8000-000000000010'),
      [field]: value,
    }
    const { db } = recordingDb([row])

    await expect(listingOn(db).list({ tenantId: TENANT_ID, limit: 10 })).rejects.toThrow(
      'orphaned tenant state'
    )
  })
})

// ---------------------------------------------------------------------------------------------
// Deployment-scoped visibility
// ---------------------------------------------------------------------------------------------

type CatalogFixtureRow = ReturnType<typeof catalogRow>

/**
 * A fake database that EVALUATES the listing query instead of replaying canned rows: it reads the
 * bound parameters in the order the SQL binds them (tenant, visible publishers, cursor slug twice,
 * cursor id, limit + 1) and applies the publisher predicate, the keyset tuple predicate, the
 * `(slug, id)` order and the limit to an in-memory catalog. Pagination tests therefore see what
 * Postgres would return, including rows the filter must exclude.
 */
function evaluatingDb(catalog: readonly CatalogFixtureRow[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const [, publishers, cursorSlug, , cursorId, limitPlusOne] = query.parameters as [
          string,
          string[],
          string | null,
          string | null,
          string | null,
          number,
        ]
        const rows = catalog
          .filter((row) => publishers.includes(row.catalog_publisher))
          .filter(
            (row) =>
              cursorSlug === null ||
              row.catalog_slug > cursorSlug ||
              (row.catalog_slug === cursorSlug && row.catalog_id > cursorId!)
          )
          .sort((a, b) =>
            a.catalog_slug === b.catalog_slug
              ? a.catalog_id.localeCompare(b.catalog_id)
              : a.catalog_slug.localeCompare(b.catalog_slug)
          )
          .slice(0, limitPlusOne)
        return { rows }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by plugin listing')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

function recordingLogger() {
  const warnings: { fields: Record<string, unknown>; message: string }[] = []
  return {
    warnings,
    logger: {
      warn: (fields: Record<string, unknown>, message: string) =>
        void warnings.push({ fields, message }),
    },
  }
}

const devPreviewRow = catalogRow('mvp-light-probe', '00000000-0000-4000-8000-000000000031')

/** A second reviewed publisher that IS allowed on production and Demo — test-only, never committed. */
const productionKey: TrustedPublisherKey = {
  keyId: 'test-production-key',
  publicKeyBase64: REVIEWED_TRUSTED_PUBLISHER_KEYS[0]!.publicKeyBase64,
  publisher: 'sara-production-test',
  trustLevel: 'internal',
  status: 'active',
  allowedDeployments: ['production', 'demo'],
}
const productionRow = catalogRow(
  'production-plugin',
  '00000000-0000-4000-8000-000000000032',
  'sara-production-test'
)

function expectEmptyPage(page: Awaited<ReturnType<PluginCatalogListing['list']>>): void {
  expect(page).toEqual({
    schema: 'sara.plugins.list.v1',
    state: 'available',
    scope: { kind: 'tenant', tenant_id: TENANT_ID },
    items: [],
    page: { limit: 10, next_cursor: null },
  })
}

describe('PluginCatalogListing — deployment-scoped visibility', () => {
  it('(i) production does not list a sara-dev-preview-only catalog row that exists in the database', async () => {
    const { db, queries } = evaluatingDb([devPreviewRow])
    const { warnings, logger } = recordingLogger()

    const page = await listingOn(db, 'production', { logger }).list({
      tenantId: TENANT_ID,
      limit: 10,
    })

    expectEmptyPage(page)
    expect(queries).toHaveLength(0)
    expect(warnings).toEqual([
      {
        fields: { reason_code: 'no_publisher_trusted_on_deployment' },
        message: 'Plugin catalog listing: no catalog entry is visible on this deployment',
      },
    ])
  })

  it('(i) production with a production-trusted publisher lists that publisher and still hides the dev-preview row', async () => {
    const { db, queries } = evaluatingDb([devPreviewRow, productionRow])

    const page = await listingOn(db, 'production', {
      trustedKeys: [...REVIEWED_TRUSTED_PUBLISHER_KEYS, productionKey],
    }).list({ tenantId: TENANT_ID, limit: 10 })

    expect(page.items.map((item) => item.slug)).toEqual(['production-plugin'])
    expect(queries[0]!.parameters[1]).toEqual(['sara-production-test'])
  })

  it('(ii) Demo does not list the sara-dev-preview-only row', async () => {
    const { db, queries } = evaluatingDb([devPreviewRow])
    expectEmptyPage(await listingOn(db, 'demo').list({ tenantId: TENANT_ID, limit: 10 }))
    // The committed Demo-only key makes publisher SARA (and only SARA) visible on Demo.
    expect(queries).toHaveLength(1)
    expect(queries[0]!.parameters[1]).toEqual(['SARA'])

    const withDemoPublisher = evaluatingDb([devPreviewRow, productionRow])
    const page = await listingOn(withDemoPublisher.db, 'demo', {
      trustedKeys: [...REVIEWED_TRUSTED_PUBLISHER_KEYS, productionKey],
    }).list({ tenantId: TENANT_ID, limit: 10 })
    expect(page.items.map((item) => item.publisher)).toEqual(['sara-production-test'])
  })

  it('(ii) the real resolver names the Demo Core as demo, and demo lists only the SARA publisher from the committed keys', async () => {
    const deployment = resolvePluginKeyDeployment({
      SARA_RUNTIME_ENVIRONMENT: 'dev',
      SARA_PROCESS_NAME: 'sara-core-demo',
    })
    expect(deployment).toBe('demo')
    const { db, queries } = evaluatingDb([devPreviewRow])
    expectEmptyPage(await listingOn(db, deployment).list({ tenantId: TENANT_ID, limit: 10 }))
    expect(queries[0]!.parameters[1]).toEqual(['SARA'])

    const withSaraRow = evaluatingDb([
      devPreviewRow,
      catalogRow('dev-control', '00000000-0000-4000-8000-000000000033', 'SARA'),
    ])
    const page = await listingOn(withSaraRow.db, deployment).list({
      tenantId: TENANT_ID,
      limit: 10,
    })
    expect(page.items.map((item) => item.slug)).toEqual(['dev-control'])
  })

  it('(ii) production and dev-preview do not list the SARA publisher from the committed keys', async () => {
    const saraRow = catalogRow('dev-control', '00000000-0000-4000-8000-000000000033', 'SARA')
    const production = evaluatingDb([saraRow])
    expectEmptyPage(
      await listingOn(production.db, 'production').list({ tenantId: TENANT_ID, limit: 10 })
    )
    expect(production.queries).toHaveLength(0)
    const devPreview = evaluatingDb([saraRow])
    expectEmptyPage(
      await listingOn(devPreview.db, 'dev-preview').list({ tenantId: TENANT_ID, limit: 10 })
    )
    expect(devPreview.queries[0]!.parameters[1]).toEqual([DEV_PREVIEW_PUBLISHER])
  })

  it('(iii) an unidentified deployment lists nothing, answers 200-shaped, and warns once with the reason code', async () => {
    for (const source of [
      {},
      { SARA_RUNTIME_ENVIRONMENT: '' },
      { SARA_RUNTIME_ENVIRONMENT: '   ', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
      { SARA_RUNTIME_ENVIRONMENT: 'dev' },
      { SARA_RUNTIME_ENVIRONMENT: 'staging', SARA_PROCESS_NAME: 'sara-core-dev-preview' },
    ]) {
      const deployment = resolvePluginKeyDeployment(source)
      expect(deployment).toBeNull()
      const { db, queries } = evaluatingDb([devPreviewRow])
      const { warnings, logger } = recordingLogger()
      const listing = listingOn(db, deployment, { logger })

      expectEmptyPage(await listing.list({ tenantId: TENANT_ID, limit: 10 }))
      expectEmptyPage(await listing.list({ tenantId: TENANT_ID, limit: 10 }))

      expect(queries).toHaveLength(0)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]!.fields).toEqual({ reason_code: 'deployment_unidentified' })
      const logged = JSON.stringify(warnings)
      for (const value of Object.values(source)) {
        if (value.trim() !== '') expect(logged).not.toContain(value)
      }
    }
  })

  it('(iii) an empty publisher set lists nothing: no keys, or only revoked keys', async () => {
    for (const trustedKeys of [
      [],
      [{ ...REVIEWED_TRUSTED_PUBLISHER_KEYS[0]!, status: 'revoked' as const }],
    ]) {
      const { db, queries } = evaluatingDb([devPreviewRow])
      const { warnings, logger } = recordingLogger()
      expectEmptyPage(
        await listingOn(db, 'dev-preview', { trustedKeys, logger }).list({
          tenantId: TENANT_ID,
          limit: 10,
        })
      )
      expect(queries).toHaveLength(0)
      expect(warnings.map((entry) => entry.fields)).toEqual([
        { reason_code: 'no_publisher_trusted_on_deployment' },
      ])
    }
  })

  it('(iii) still rejects a malformed cursor when nothing is visible', async () => {
    const { db } = evaluatingDb([])
    await expect(
      listingOn(db, null).list({ tenantId: TENANT_ID, limit: 10, cursor: 'not-json' })
    ).rejects.toBeInstanceOf(InvalidPluginListCursorError)
  })

  it('(iv) dev-preview lists the sara-dev-preview-only row with the committed keys', async () => {
    const deployment = resolvePluginKeyDeployment({
      SARA_RUNTIME_ENVIRONMENT: 'dev',
      SARA_PROCESS_NAME: 'sara-core-dev-preview',
    })
    expect(deployment).toBe('dev-preview')
    const { db } = evaluatingDb([devPreviewRow, productionRow])
    const { warnings, logger } = recordingLogger()

    const page = await listingOn(db, deployment, { logger }).list({
      tenantId: TENANT_ID,
      limit: 10,
    })

    expect(page.items.map((item) => [item.slug, item.publisher])).toEqual([
      ['mvp-light-probe', DEV_PREVIEW_PUBLISHER],
    ])
    expect(page.page.next_cursor).toBeNull()
    expect(warnings).toEqual([])
  })

  it('(v) paginates over visible rows only: full pages, correct cursors, nothing skipped or repeated', async () => {
    // Interleave visible and invisible rows, including a slug tie broken by id.
    const catalog: CatalogFixtureRow[] = []
    const visible: string[] = []
    for (let index = 0; index < 13; index += 1) {
      const slug = `plugin-${String(index).padStart(2, '0')}`
      const id = `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`
      const isVisible = index % 3 !== 1
      catalog.push(catalogRow(slug, id, isVisible ? DEV_PREVIEW_PUBLISHER : 'sara-production-test'))
      if (isVisible) visible.push(`${slug}/${id}`)
    }
    catalog.push(
      catalogRow('plugin-05', '00000000-0000-4000-8000-000000000099', DEV_PREVIEW_PUBLISHER)
    )
    visible.push('plugin-05/00000000-0000-4000-8000-000000000099')
    visible.sort()
    const { db, queries } = evaluatingDb([...catalog].reverse())
    const listing = listingOn(db, 'dev-preview', {
      trustedKeys: [...REVIEWED_TRUSTED_PUBLISHER_KEYS, productionKey],
    })

    const seen: string[] = []
    const pageSizes: number[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await listing.list({ tenantId: TENANT_ID, limit: 3, cursor })
      pageSizes.push(page.items.length)
      for (const item of page.items) {
        expect(item.publisher).toBe(DEV_PREVIEW_PUBLISHER)
        seen.push(`${item.slug}/${item.id}`)
      }
      if (page.page.next_cursor === null) break
      cursor = page.page.next_cursor
    }

    expect(seen).toEqual(visible)
    expect(visible).toHaveLength(10)
    // Every page but the last is full: the filter ran before LIMIT, not after it.
    expect(pageSizes).toEqual([3, 3, 3, 1])
    expect(queries).toHaveLength(4)
    for (const query of queries) expect(query.parameters[1]).toEqual([DEV_PREVIEW_PUBLISHER])
  })

  it('(v) an exact multiple of the page size ends with a null cursor, not an empty extra page', async () => {
    const { db, queries } = evaluatingDb([
      catalogRow('a', '00000000-0000-4000-8000-000000000041'),
      catalogRow('b', '00000000-0000-4000-8000-000000000042', 'sara-production-test'),
      catalogRow('c', '00000000-0000-4000-8000-000000000043'),
    ])
    const page = await listingOn(db).list({ tenantId: TENANT_ID, limit: 2 })
    expect(page.items.map((item) => item.slug)).toEqual(['a', 'c'])
    expect(page.page.next_cursor).toBeNull()
    expect(queries).toHaveLength(1)
  })

  it('(vi) binds the publisher set as one text[] parameter and never interpolates it', async () => {
    const hostile = "x') OR TRUE --"
    const { db, queries } = evaluatingDb([])
    await listingOn(db, 'dev-preview', {
      trustedKeys: [
        ...REVIEWED_TRUSTED_PUBLISHER_KEYS,
        { ...productionKey, publisher: hostile, allowedDeployments: ['dev-preview'] },
      ],
    }).list({ tenantId: TENANT_ID, limit: 5 })

    const query = queries[0]!
    expect(query.sql).toContain('catalog.publisher = ANY($2::text[])')
    expect(query.parameters[1]).toEqual([DEV_PREVIEW_PUBLISHER, hostile].sort())
    expect(query.sql).not.toContain(DEV_PREVIEW_PUBLISHER)
    expect(query.sql).not.toContain(hostile)
    // The publisher predicate precedes ORDER BY / LIMIT in the same WHERE, so it bounds the page.
    const where = query.sql.slice(query.sql.indexOf('WHERE'))
    expect(where.indexOf('catalog.publisher = ANY')).toBeLessThan(where.indexOf('ORDER BY'))
  })

  it('resolves the deployment once per listing, not per request', async () => {
    const { db } = evaluatingDb([devPreviewRow])
    let calls = 0
    const listing = new PluginCatalogListing(db, {
      readDeployment: () => {
        calls += 1
        return 'dev-preview'
      },
    })
    await listing.list({ tenantId: TENANT_ID, limit: 10 })
    await listing.list({ tenantId: TENANT_ID, limit: 10 })
    expect(calls).toBe(1)
  })

  it('fails closed when the database returns a row outside the visible publisher set', async () => {
    // A replaying fake ignores the predicate, standing in for a SQL regression.
    const { db } = recordingDb([devPreviewRow, productionRow])
    await expect(listingOn(db).list({ tenantId: TENANT_ID, limit: 10 })).rejects.toThrow(
      'not visible on this deployment'
    )
  })
})
