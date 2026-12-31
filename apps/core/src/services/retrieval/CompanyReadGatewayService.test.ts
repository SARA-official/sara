const vatPrefix = ['AT', 'U'].join('')
import {
  type CompiledQuery,
  type Driver,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import {
  CompanyReadGatewayService,
  normalizeCompanyContacts,
  parseCompanyRecordRef,
  normalizeCompanyVatId,
  normalizeCompanyServices,
  normalizeCompanySourceRefs,
} from './CompanyReadGatewayService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const VERBAND = '55555555-5555-4555-8555-555555555555'

/** The same recording harness the email and contact gateway tests use. */
function recordingDb(responses: Array<{ rows: unknown[] } | Error> = [], options: {
  afterReadSettings?: () => void
  restoreError?: Error
} = {}) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const driver: Driver = new DummyDriver()
  const transactions: Array<{ kind: 'begin' | 'commit' | 'rollback'; isolationLevel?: string }> = []
  driver.beginTransaction = async (_connection, settings) => {
    transactions.push({ kind: 'begin', isolationLevel: settings.isolationLevel })
  }
  driver.commitTransaction = async () => { transactions.push({ kind: 'commit' }) }
  driver.rollbackTransaction = async () => { transactions.push({ kind: 'rollback' }) }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('current_setting')) return { rows: [{
          statement_timeout: '1500ms', plan_cache_mode: 'force_generic_plan',
        }] }
        if (query.sql.includes('set_config')) {
          if (query.sql.includes("'force_custom_plan'")) options.afterReadSettings?.()
          else if (options.restoreError) throw options.restoreError
          return { rows: [] }
        }
        const response = queue.shift()
        if (response instanceof Error) throw response
        return response ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by company reads')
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
    transactions,
  }
}

function companyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: VERBAND,
    name: 'Muster & Partner',
    industry: 'Verband',
    website: 'https://example.invalid',
    size: 'small',
    linked_contact_count: '2',
    ...overrides,
  }
}

describe('CompanyReadGatewayService transaction ownership', () => {
  const read = (gateway: CompanyReadGatewayService, shape: 'list' | 'detail') => shape === 'list'
    ? gateway.list({ tenantId: TENANT, name: 'Muster & Partner', count: 2 })
    : gateway.detail({ tenantId: TENANT, companyId: VERBAND })
  const rows = () => [{ rows: [{ ...companyRow(), contacts: {}, created_at: null, updated_at: null }] }, { rows: [] }]

  it.each(['list', 'detail'] as const)('opens and commits its own transaction for a root %s read', async shape => {
    const fixture = recordingDb(rows())
    await read(new CompanyReadGatewayService(fixture.db), shape)
    expect(fixture.transactions.map(entry => entry.kind)).toEqual(['begin', 'commit'])
    expect(fixture.queries[0]?.sql).toContain('set_config')
    expect(fixture.queries.some(query => query.sql.includes('current_setting'))).toBe(false)
    await fixture.db.destroy()
  })

  it.each(['list', 'detail'] as const)('reuses the outer serializable transaction for %s and restores its settings', async shape => {
    const fixture = recordingDb(rows())
    await fixture.db.transaction().setIsolationLevel('serializable').execute(async trx => {
      const result = await read(new CompanyReadGatewayService(trx), shape)
      expect(result.companies[0]?.name).toBe('Muster & Partner')
      expect(result.stage_timings.pool_wait_ms).toBe(0)
      const scan = fixture.queries.find(query => query.sql.includes('FROM public.company c'))!
      expect(scan.sql).toContain('WHERE c.tenant_id =')
      expect(scan.sql).toContain('AND c.deleted_at IS NULL')
      expect(scan.parameters).toContain(TENANT)
      expect(fixture.queries[0]?.sql).toContain('current_setting')
      expect(fixture.queries[1]?.sql).toContain('force_custom_plan')
      const restored = fixture.queries.at(-1)!
      expect(restored.sql).toContain("set_config('statement_timeout'")
      expect(restored.sql).toContain("set_config('plan_cache_mode'")
      expect(restored.parameters).toEqual(['1500ms', 'force_generic_plan'])
    })
    expect(fixture.transactions).toEqual([{ kind: 'begin', isolationLevel: 'serializable' }, { kind: 'commit' }])
    await fixture.db.destroy()
  })

  it.each(['list', 'detail'] as const)('propagates a %s SQL failure unchanged for the outer owner to roll back', async shape => {
    const cause = Object.assign(new Error('company read failed'), { code: '40001' })
    const fixture = recordingDb([cause], { restoreError: Object.assign(new Error('transaction aborted'), { code: '25P02' }) })
    await expect(fixture.db.transaction().setIsolationLevel('serializable').execute(trx =>
      read(new CompanyReadGatewayService(trx), shape)
    )).rejects.toBe(cause)
    expect(fixture.transactions).toEqual([{ kind: 'begin', isolationLevel: 'serializable' }, { kind: 'rollback' }])
    // The best-effort restore also fails, but must never replace the original read error.
    expect(fixture.queries.at(-1)?.sql).toContain('set_config')
    expect(fixture.queries.filter(query => query.sql.includes('FROM public.company c'))).toHaveLength(1)
    await fixture.db.destroy()
  })

  it.each(['list', 'detail'] as const)('restores settings after a %s JS abort when its caller keeps the transaction', async shape => {
    const cause = new Error('read cancelled')
    const controller = new AbortController()
    const fixture = recordingDb([], { afterReadSettings: () => controller.abort(cause) })
    await fixture.db.transaction().setIsolationLevel('serializable').execute(async trx => {
      const gateway = new CompanyReadGatewayService(trx)
      await expect(shape === 'list'
        ? gateway.list({ tenantId: TENANT, signal: controller.signal })
        : gateway.detail({ tenantId: TENANT, companyId: VERBAND, signal: controller.signal })
      ).rejects.toBe(cause)
      expect(fixture.queries.at(-1)?.parameters).toEqual(['1500ms', 'force_generic_plan'])
      await sql`SELECT 1`.execute(trx)
    })
    expect(fixture.transactions).toEqual([{ kind: 'begin', isolationLevel: 'serializable' }, { kind: 'commit' }])
    expect(fixture.queries.some(query => query.sql.includes('FROM public.company c'))).toBe(false)
    await fixture.db.destroy()
  })
})

function statements(queries: CompiledQuery[]): string[] {
  return queries
    .map((query) => query.sql)
    .filter((sql) => !/^(begin|commit|rollback)/i.test(sql.trim()))
}

describe('parseCompanyRecordRef', () => {
  it('accepts the prefixed and bare spellings and refuses the rest', () => {
    expect(parseCompanyRecordRef(`company:${VERBAND}`)).toBe(VERBAND)
    expect(parseCompanyRecordRef(VERBAND.toUpperCase())).toBe(VERBAND)
    expect(() => parseCompanyRecordRef('company:muster-partner')).toThrow(/record_ref/)
  })
})

describe('normalizeCompanyContacts', () => {
  it('reduces every recognised shape to label and address pairs', () => {
    expect(normalizeCompanyContacts({ email: 'Office@Example.TEST', name: 'Office' })).toEqual([
      { label: 'Office', email: 'office@example.test' },
    ])
    expect(
      normalizeCompanyContacts({ emails: [{ label: 'Buchhaltung', value: 'ap@example.test' }] })
    ).toEqual([{ label: 'Buchhaltung', email: 'ap@example.test' }])
    expect(normalizeCompanyContacts([{ name: 'Erika', email: 'erika@example.test' }])).toEqual([
      { label: 'Erika', email: 'erika@example.test' },
    ])
  })

  it('drops what it does not recognise rather than passing the blob through', () => {
    // An unrecognised shape carried verbatim is the raw blob again, one level down. The column is
    // free-form jsonb that nothing validates, so "pass it along" has no upper bound.
    expect(
      normalizeCompanyContacts({ crm: { pipeline: { stage: 'won', notes: 'x'.repeat(5000) } } })
    ).toEqual([])
    expect(normalizeCompanyContacts(null)).toEqual([])
    expect(normalizeCompanyContacts('office@example.test')).toEqual([])
  })

  it('caps the pairs and never repeats one', () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      label: `Kontakt ${index}`,
      value: `k${index}@example.test`,
    }))
    expect(normalizeCompanyContacts({ emails: [...many, ...many] })).toHaveLength(8)
  })
})

describe('CompanyReadGatewayService.list', () => {
  it('scans only active companies for the requested tenant', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    await new CompanyReadGatewayService(db).list({ tenantId: TENANT, count: 2 })

    const scan = queries.find((query) => query.sql.includes('FROM public.company c'))!
    expect(scan.sql).toContain('WHERE c.tenant_id =')
    expect(scan.sql).toContain('AND c.deleted_at IS NULL')
    expect(scan.parameters).toContain(TENANT)
  })

  it('sets the statement budget and the plan-cache mode before it reads anything', async () => {
    const { db, queries } = recordingDb([{ rows: [companyRow()] }])

    await new CompanyReadGatewayService(db).list({ tenantId: TENANT })

    const issued = statements(queries)
    expect(issued[0]).toContain('set_config')
    expect(issued[0]).toContain('statement_timeout')
    expect(issued[0]).toContain('force_custom_plan')
    const settings = queries.find((query) => query.sql.includes('set_config'))!
    expect(settings.parameters).toEqual(['10000'])
    // And it is the FIRST thing the transaction does, or the read it guards runs unguarded.
    expect(statements(queries).indexOf(settings.sql)).toBe(0)
  })

  it('counts current affiliations in the same statement, and never with a fragment match', async () => {
    const { db, queries } = recordingDb([{ rows: [companyRow()] }])

    const result = await new CompanyReadGatewayService(db).list({ tenantId: TENANT })

    const scan = statements(queries)[1]!
    expect(scan).toContain('cc.is_current = true')
    expect(scan.toLowerCase()).not.toContain('ilike')
    expect(result.companies[0]?.linked_contact_count).toBe(2)
    // The count arrives from pg as a bigint string; a string here would print as "2" and compare
    // as neither 2 nor "2" downstream.
    expect(typeof result.companies[0]?.linked_contact_count).toBe('number')
  })

  it('probes one row past the ceiling and reports a truncated scan as unable to deny', async () => {
    const { db, queries } = recordingDb([
      {
        rows: Array.from({ length: 101 }, (_, index) =>
          companyRow({ id: `5555555${index.toString().padStart(2, '0')}` })
        ),
      },
    ])

    const result = await new CompanyReadGatewayService(db).list({ tenantId: TENANT })

    // 100 and not 50: the scan ceiling is pinned to the count cap, so "raise count" is advice the
    // server can honour at every value it accepts (doc 53B point 12).
    expect(queries[1]?.parameters).toContain(101)
    expect(result.coverage.predicate_exhausted).toBe(false)
    expect(result.coverage.negative_claims_allowed).toBe(false)
    expect(result.coverage.examined_count).toBe(100)
    // A ceiling hit is the one case raising count cannot fix, and the read says so instead of
    // repeating the advice.
    expect(result.limitations.some((line) => line.includes('first 100 companies'))).toBe(true)
    expect(result.limitations.some((line) => line.includes('raise count'))).toBe(false)
  })

  it('keeps twenty list records inside the preview budget', async () => {
    // Doc 48's discipline, pinned as a number rather than as an intention. A field added to this
    // record without a ceiling fails here first.
    const { db } = recordingDb([
      {
        rows: Array.from({ length: 20 }, (_, index) =>
          companyRow({ id: `5555555${index.toString().padStart(2, '0')}` })
        ),
      },
    ])

    const result = await new CompanyReadGatewayService(db).list({ tenantId: TENANT, count: 20 })

    expect(result.companies).toHaveLength(20)
    expect(Buffer.byteLength(JSON.stringify(result.companies), 'utf8')).toBeLessThanOrEqual(
      6 * 1024
    )
  })

  it('serves an empty book as an honest negative', async () => {
    const { db } = recordingDb([{ rows: [] }])

    const result = await new CompanyReadGatewayService(db).list({ tenantId: TENANT })

    expect(result.companies).toEqual([])
    expect(result.coverage.predicate_exhausted).toBe(true)
    expect(result.coverage.negative_claims_allowed).toBe(true)
  })
})

describe('CompanyReadGatewayService.detail', () => {
  it('returns only active rows for the exact tenant and company reference', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    await new CompanyReadGatewayService(db).detail({ tenantId: TENANT, companyId: VERBAND })

    const scan = queries.find((query) => query.sql.includes('FROM public.company c'))!
    expect(scan.sql).toContain('WHERE c.tenant_id =')
    expect(scan.sql).toContain('AND c.id =')
    expect(scan.sql).toContain('AND c.deleted_at IS NULL')
    expect(scan.sql).toContain('LIMIT 1')
    expect(scan.parameters).toContain(TENANT)
    expect(scan.parameters).toContain(VERBAND)
  })

  it('lists the current people, ordered, capped, with the count left truthful', async () => {
    const people = Array.from({ length: 15 }, (_, index) => ({
      person_id: `2222222${index.toString().padStart(2, '0')}`,
      display_name: `Person ${index}`,
      role_title: 'Mitglied',
      department: null,
      is_primary: index === 0,
      linked_at: new Date('2026-02-01T00:00:00.000Z'),
    }))
    const { db, queries } = recordingDb([
      {
        rows: [
          {
            ...companyRow({ linked_contact_count: '60' }),
            contacts: {},
            created_at: null,
            updated_at: null,
          },
        ],
      },
      { rows: people },
    ])

    const result = await new CompanyReadGatewayService(db).detail({
      tenantId: TENANT,
      companyId: VERBAND,
    })

    const record = result.companies[0]!
    expect(record.linked_people).toHaveLength(15)
    expect(record.linked_contact_count).toBe(60)
    const linkage = statements(queries)[2]!
    expect(linkage).toContain('cc.is_current = true')
    // The company's primary contact leads: its own column after migration M8, the shared flag
    // before it.
    expect(linkage).toContain(
      "coalesce((to_jsonb(cc)->>'is_company_primary_contact')::boolean, cc.is_primary)"
    )
    expect(linkage).toContain('ORDER BY is_primary DESC, cc.created_at DESC, p.id')
    // The number is the fact and the list is the preview; a reader must be told which is which.
    expect(result.limitations[0]).toContain('The count is complete, the list is not.')
  })

  it('never serves the raw contacts blob or the metadata blob', async () => {
    const { db } = recordingDb([
      {
        rows: [
          {
            ...companyRow(),
            contacts: { email: 'office@example.test', internal_crm_dump: 'x'.repeat(4000) },
            created_at: new Date('2026-01-01T00:00:00.000Z'),
            updated_at: new Date('2026-08-01T00:00:00.000Z'),
          },
        ],
      },
      { rows: [] },
    ])

    const result = await new CompanyReadGatewayService(db).detail({
      tenantId: TENANT,
      companyId: VERBAND,
    })

    const record = result.companies[0] as unknown as Record<string, unknown>
    expect(record.contacts).toEqual([{ label: null, email: 'office@example.test' }])
    expect(Object.hasOwn(record, 'metadata')).toBe(false)
    expect(JSON.stringify(record)).not.toContain('internal_crm_dump')
  })

  it('reports an unknown reference as not found and runs no satellite statement', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    const result = await new CompanyReadGatewayService(db).detail({
      tenantId: TENANT,
      companyId: VERBAND,
    })

    expect(result.status).toBe('not_found')
    expect(result.limitations[0]).toContain(`No company company:${VERBAND}`)
    expect(statements(queries)).toHaveLength(2)
  })
})


describe('CompanyReadGatewayService structured company fields', () => {
  const source = { ref: 'https://firmen.wko.at/source', run_id: '66666666-6666-4666-8666-666666666666', step_id: '77777777-7777-4777-8777-777777777777' }
  it('exposes only bounded typed values, not raw metadata or unexpected source properties', () => {
    expect(normalizeCompanyVatId(` ${vatPrefix.toLowerCase()}57096109 `)).toBe(`${vatPrefix}57096109`)
    expect(normalizeCompanyVatId({ raw: 'not a scalar' })).toBeNull()
    expect(normalizeCompanyVatId('x'.repeat(41))).toBeNull()
    expect(normalizeCompanyServices(['Controlling', {}, '', 'x'.repeat(301)])).toEqual(['Controlling'])
    expect(normalizeCompanyServices(Array.from({ length: 101 }, () => 'Beratung'))).toHaveLength(100)
    expect(normalizeCompanySourceRefs([{ ...source, arbitrary_blob: { secret: 'never carry this' } }])).toEqual([source])
    expect(normalizeCompanySourceRefs([{ ...source, ref: 'javascript:alert(1)' }, { ...source, ref: 'https://user:secret@example.test' }, { ...source, run_id: 'foreign prose' }])).toEqual([])
  })
  it('selects only the three explicit metadata fields and reports omitted values on detail', async () => {
    const { db, queries } = recordingDb([{ rows: [{ ...companyRow(), contacts: {}, vat_id: `${vatPrefix}57096109`,
      services: ['Controlling'], services_stored_count: 2, source_refs: [source], source_refs_stored_count: 21,
      created_at: null, updated_at: null }] }, { rows: [] }])
    const result = await new CompanyReadGatewayService(db).detail({ tenantId: TENANT, companyId: VERBAND })
    expect(result.companies[0]).toMatchObject({ vat_id: `${vatPrefix}57096109`, services: ['Controlling'], source_refs: [source], structured_fields_omitted: { services: 1, source_refs: 20 } })
    expect(result.companies[0]).not.toHaveProperty('metadata')
    const scan = queries.find(query => query.sql.includes('FROM public.company c'))!
    expect(scan.sql).toContain("c.metadata->'vat_id'")
    expect(scan.sql).toContain("c.metadata->'services'")
    expect(scan.sql).toContain("c.metadata->'source_refs'")
    expect(scan.sql).toContain('LIMIT 100')
    expect(scan.sql).toContain('LIMIT 20')
    expect(scan.sql).not.toMatch(/c\.metadata\s*(?:,|AS)/i)
    expect(result.limitations.join(' ')).toContain('Do not claim complete source/service coverage')
    await db.destroy()
  })
  it('finds an existing company by the exact recorded UID under the unchanged tenant/deletion boundary', async () => {
    const { db, queries } = recordingDb([{ rows: [{ ...companyRow(), vat_id: `${vatPrefix}57096109` }] }])
    const result = await new CompanyReadGatewayService(db).list({ tenantId: TENANT, name: `${vatPrefix}57096109` })
    expect(result.companies[0]?.vat_id).toBe(`${vatPrefix}57096109`)
    const scan = queries.find(query => query.sql.includes('FROM public.company c'))!
    expect(scan.sql).toContain("upper(btrim(c.metadata->>'vat_id'))")
    expect(scan.sql).toContain('WHERE c.tenant_id =')
    expect(scan.sql).toContain('c.deleted_at IS NULL')
    expect(scan.parameters).toContain(`${vatPrefix}57096109`)
    await db.destroy()
  })
})
