import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import r54Cases from '../atomic-units/MemoryCommitService.r54.fixture.json'
import { createChatAtomicUnitSubjectResolverDependencies,
  preparedAtomicUnitChatMaterializationInternals } from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import {
  contactDisplayName,
  ContactReadGatewayService,
  parseContactRecordRef,
} from './ContactReadGatewayService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const ERIKA = '22222222-2222-4222-8222-222222222222'

/**
 * A Kysely over a driver that records every statement and answers from a queue.
 *
 * The same harness the email gateway's tests use, for the same reason: the interesting assertions
 * here are about the SQL that was issued, and a mock that only returns rows cannot see it.
 */
function recordingDb(
  responses: Array<{ rows: unknown[] }> = [],
  policyWithheldCount = 0
) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        // The transaction-settings statement is not one of the reads, so it never consumes a
        // queued response; otherwise every test would have to pad its fixtures with a blank.
        if (query.sql.includes('set_config')) return { rows: [] }
        if (query.sql.includes('policy_withheld_count')) {
          return { rows: [{ policy_withheld_count: policyWithheldCount }] }
        }
        return queue.shift() ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by contact reads')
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
    driver,
  }
}

function contactRow(input: {
  id?: string
  record_version?: number
  first_name?: string
  last_name?: string
  nickname?: string | null
  contacts?: unknown
  company_name?: string | null
}) {
  return {
    id: input.id ?? ERIKA,
    record_version: input.record_version ?? 0,
    first_name: input.first_name ?? 'Erika',
    last_name: input.last_name ?? 'Muster',
    nickname: input.nickname ?? null,
    contacts: input.contacts ?? { email: 'contactb81101e4@example.invalid' },
    company_name: input.company_name ?? null,
  }
}

describe('parseContactRecordRef', () => {
  it('accepts the reference forms this codebase already emits', () => {
    expect(parseContactRecordRef(`person:${ERIKA}`)).toBe(ERIKA)
    expect(parseContactRecordRef(`contact:${ERIKA}`)).toBe(ERIKA)
    expect(parseContactRecordRef(ERIKA)).toBe(ERIKA)
  })

  it('refuses a reference that would silently resolve to nothing', () => {
    // A ref that parses to garbage produces an empty detail read, and an empty detail read gets
    // read as "this contact has no data" rather than "there is no such reference".
    expect(() => parseContactRecordRef('person:not-a-uuid')).toThrow(/record_ref/)
    expect(() => parseContactRecordRef('email_thread:' + ERIKA)).toThrow(/record_ref/)
  })
})

describe('contactDisplayName', () => {
  it('assembles the name from the parts that are present', () => {
    expect(
      contactDisplayName({ title_before: 'Dr.', first_name: 'Erika', last_name: 'Muster' })
    ).toBe('Dr. Erika Muster')
    expect(contactDisplayName({ first_name: 'Erika', last_name: null })).toBe('Erika')
  })
})

describe('ContactReadGatewayService statement hygiene', () => {
  it.each(['list', 'detail'] as const)('reuses the memory writer Transaction for %s without nesting', async shape => {
    const { db, queries, driver } = recordingDb([{ rows: [{ ...contactRow({}), ai_source_eligible: true }] }])
    const acquire = vi.spyOn(driver, 'acquireConnection')
    try {
      await db.transaction().execute(async trx => {
        // An actual Kysely Transaction, not a fluent mock that silently permits nesting.
        expect(trx.isTransaction).toBe(true)
        expect(() => trx.transaction()).toThrow('calling the transaction method for a Transaction is not supported')
        const nested = vi.spyOn(trx, 'transaction')
        const reader = new ContactReadGatewayService(trx)
        const result = shape === 'list'
          ? await reader.list({ tenantId: TENANT, name: 'Erika Muster', activeOnly: true })
          : await reader.detail({ tenantId: TENANT, contactId: ERIKA })
        expect(result.contacts.map(row => row.ref)).toEqual([`person:${ERIKA}`])
        expect(nested).not.toHaveBeenCalled()
        expect(acquire).toHaveBeenCalledTimes(1)
        const scan = queries.find(query => query.sql.includes('SELECT p.id'))!
        expect(scan.sql).toContain('p.tenant_id =')
        expect(scan.parameters).toContain(TENANT)
        expect(scan.sql).toContain('contact_merge_redirect')
        expect(scan.sql).toContain('connector_contact_link')
        expect(queries[0]!.sql).toContain('set_config')
      })
    } finally { await db.destroy() }
  })

  it.each(r54Cases)('binds stored R54 case $case through the native resolver on a real Transaction', async row => {
    const person = row.expected_contact
    const { db, queries } = recordingDb([
      { rows: person ? [contactRow({ id: person.id, first_name: person.first_name, last_name: person.last_name, contacts: {} })] : [] },
      { rows: [{ id: ERIKA, no_ai_usage: false, deleted_at: null }] },
    ])
    try {
      await db.transaction().execute(async trx => {
        const deps = createChatAtomicUnitSubjectResolverDependencies(trx)
        const resolve = preparedAtomicUnitChatMaterializationInternals.resolveExplicitChatStatementSubject
        const about = person ? { kind: 'contact' as const, name: (person.first_name + ' ' + person.last_name).trim() } : undefined
        // Semantic about is supplied by the writer-translation test; lookup and binding are real.
        const input: Parameters<typeof resolve>[1] = {
          memoryPass: {} as never,
          memorySubject: { tenant_id: TENANT, object_type: 'user', object_id: ERIKA },
          memoryScope: 'user', tenantId: TENANT, requestedByUserId: ERIKA,
          threadId: row.source_thread_id, turnId: row.source_turn_id, runId: ERIKA, userMessageId: ERIKA,
          classifier: { provider: 'offline', model: 'offline', promptVersion: 'offline' },
          proposal: { assertionId: 'u0', category: 'source_fact', labelKey: 'chat.source_fact',
            summary: row.entry.value, sourceQuote: row.entry.sources[0]!.quote },
        }
        const binding = await resolve(deps, input, 'chat.source_fact', about)
        expect(binding).toMatchObject({ outcome: 'resolved', subject: {
          tenant_id: TENANT, object_type: person ? 'contact' : 'user', object_id: person?.id ?? ERIKA,
        } })
        expect(binding.subjectResolutionError).toBeUndefined()
        if (person) {
          const scan = queries.find(query => query.sql.includes('SELECT p.id'))!
          expect(scan.parameters).toContain(TENANT)
          expect(scan.sql).toContain('connector_contact_link')
          const ref = queries.find(query => query.sql.includes('"object_ref"'))!
          expect(ref.parameters).toContain(TENANT)
          expect(ref.parameters).toContain(person.id)
          expect(ref.sql).toContain('"no_ai_usage" =')
          expect(ref.sql).toContain('"deleted_at" is null')
        } else expect(queries).toHaveLength(0)
      })
    } finally { await db.destroy() }
  })

  it('retains source-policy denial on an existing writer Transaction', async () => {
    const { db, queries } = recordingDb([{ rows: [{ ...contactRow({}), ai_source_eligible: false }] }])
    try {
      await db.transaction().execute(async trx => {
        const result = await new ContactReadGatewayService(trx).detail({ tenantId: TENANT, contactId: ERIKA })
        expect(result.contacts).toEqual([])
        expect(result.status).toBe('not_found')
        expect(result.coverage.negative_claims_allowed).toBe(false)
        expect(queries.some(query => query.sql.includes('FROM public.contact_company'))).toBe(false)
      })
    } finally { await db.destroy() }
  })

  it('sets the configured statement budget and the custom plan mode before it reads anything', async () => {
    const { db, queries, driver } = recordingDb()
    const begin = vi.spyOn(driver, 'beginTransaction')
    vi.stubEnv('CONTACT_READ_STATEMENT_TIMEOUT_MS', '12000')

    try {
      await new ContactReadGatewayService(db).list({ tenantId: TENANT })
      expect(begin).toHaveBeenCalledWith(expect.anything(), { isolationLevel: 'read committed', accessMode: 'read only' })
      const settings = queries.find((query) => query.sql.includes('set_config'))
      expect(settings, 'no transaction settings statement was issued').toBeDefined()
      expect(settings!.parameters).toContain('12000')
      expect(settings!.sql).toContain('force_custom_plan')
      // First, or the plan it fixes has already been chosen for the statement that matters.
      expect(queries.indexOf(settings!)).toBe(0)
    } finally {
      await db.destroy()
      vi.unstubAllEnvs()
    }
  })

  it('matches a name by whole words in SQL and never by a LIKE pattern', async () => {
    const { db, queries } = recordingDb([{ rows: [contactRow({})] }])

    try {
      await new ContactReadGatewayService(db).list({ tenantId: TENANT, name: 'Erika Muster' })
      const scan = queries.find((query) => query.sql.includes('regexp_split_to_array'))!
      expect(scan.sql).toContain('regexp_split_to_array')
      // The standing justification: ILIKE '%erika%' over an address column returns
      // erika-billing@example.invalid. No address column is matched here at all.
      expect(scan.sql.toLowerCase()).not.toContain('like')
      expect(scan.sql).not.toContain('%')
      expect(scan.sql).not.toContain('contacts->>')
      expect(scan.parameters).toEqual(expect.arrayContaining(['erika', 'muster']))
    } finally {
      await db.destroy()
    }
  })

  it('reads the address side with no text predicate at all', async () => {
    const { db, queries } = recordingDb([{ rows: [contactRow({})] }])

    try {
      await new ContactReadGatewayService(db).byEmail({
        tenantId: TENANT,
        email: ' ContactB81101E4@Example.Invalid ',
      })
      const scan = queries.find((query) => query.sql.includes('p.contacts'))!
      expect(scan.sql).toContain('"p"."deleted_at" is null')
      // The address match is set equality over the extracted address set, in memory, because the
      // jsonb column carries two live element shapes. Nothing about it belongs in a predicate.
      expect(scan.sql.toLowerCase()).not.toContain('like')
      // Tenant and the scan ceiling, and nothing derived from the address: it never reaches SQL.
      expect(scan.parameters).toEqual(expect.arrayContaining([TENANT, 500]))
      expect(scan.parameters).not.toContain('contactb81101e4@example.invalid')
    } finally {
      await db.destroy()
    }
  })

  it('scans the person book tenant-scoped and bounded', async () => {
    const { db, queries } = recordingDb()

    try {
      await new ContactReadGatewayService(db).list({ tenantId: TENANT })
      const scan = queries.find((query) => query.sql.includes('p.first_name'))!
      expect(scan.sql).toContain('p.tenant_id =')
      expect(scan.sql).toContain('"p"."deleted_at" is null')
      const withheld = queries.find((query) => query.sql.includes('policy_withheld_count'))!
      expect(withheld.sql).toContain('"p"."deleted_at" is null')
      expect(scan.sql).toContain('LIMIT')
      // The bounded preview is a size decision, not an accident: two 75-KB read results took a
      // whole turn down with a provider HTTP 400. Notes, tags and metadata are not selected.
      expect(scan.sql).not.toContain('p.notes')
      expect(scan.sql).not.toContain('p.tags')
      expect(scan.sql).not.toContain('p.metadata')
      expect(scan.sql).not.toContain('selectAll')
    } finally {
      await db.destroy()
    }
  })

  it('excludes soft-deleted and merged contacts from active subject-resolution populations', async () => {
    const { db, queries } = recordingDb([{ rows: [contactRow({})] }])

    try {
      await new ContactReadGatewayService(db).list({ tenantId: TENANT, name: 'Erika Muster', activeOnly: true })
      const scan = queries.find((query) => query.sql.includes('p.first_name'))!
      const withheld = queries.find((query) => query.sql.includes('policy_withheld_count'))!
      expect(scan.sql).toContain('"p"."deleted_at" is null')
      expect(withheld.sql).toContain('"p"."deleted_at" is null')
      expect(scan.sql).toContain('contact_merge_redirect')
      expect(withheld.sql).toContain('contact_merge_redirect')
    } finally {
      await db.destroy()
    }
  })

  it.each(['list', 'by_email', 'detail'] as const)('keeps productive %s reads active and tenant-bound', async shape => {
    const { db, queries } = recordingDb([{ rows: [{ ...contactRow({}), ai_source_eligible: true }] }])
    try {
      const reader = new ContactReadGatewayService(db)
      const result = shape === 'list' ? await reader.list({ tenantId: TENANT })
        : shape === 'by_email' ? await reader.byEmail({ tenantId: TENANT, userId: 'reader', email: 'contactb81101e4@example.invalid' })
        : await reader.detail({ tenantId: TENANT, contactId: ERIKA })
      expect(result.contacts.map(row => row.ref)).toEqual([`person:${ERIKA}`])
      const scan = queries.find(query => query.sql.includes('p.first_name'))!
      expect(scan.sql).toContain('"p"."deleted_at" is null')
      expect(scan.sql).toContain('contact_merge_redirect')
      expect(scan.sql).toContain('p.tenant_id =')
      expect(scan.parameters).toContain(TENANT)
      if (shape === 'detail') expect(scan.parameters).toContain(ERIKA)
      else {
        const withheld = queries.find(query => query.sql.includes('policy_withheld_count'))!
        expect(withheld.sql).toContain('"p"."deleted_at" is null')
        expect(withheld.sql).toContain('contact_merge_redirect')
        expect(withheld.parameters).toContain(TENANT)
      }
    } finally { await db.destroy() }
  })

  it('retains an explicit internal historical list without widening productive reads', async () => {
    const { db, queries } = recordingDb([{ rows: [contactRow({})] }])
    try {
      await new ContactReadGatewayService(db).list({ tenantId: TENANT, activeOnly: false })
      const scan = queries.find(query => query.sql.includes('p.first_name'))!
      expect(scan.sql).not.toContain('"p"."deleted_at" is null')
      expect(scan.sql).toContain('p.tenant_id =')
      expect(scan.parameters).toContain(TENANT)
    } finally { await db.destroy() }
  })

  it('states when generic-source policy withholds contacts from AI and disables absence claims', async () => {
    const { db, queries } = recordingDb(
      [{ rows: [contactRow({})] }],
      2
    )

    try {
      const result = await new ContactReadGatewayService(db).list({ tenantId: TENANT })
      expect(result.contacts).toHaveLength(1)
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(result.limitations.join(' ')).toContain('2 contacts were withheld from this AI read')
      expect(result.limitations.join(' ')).toContain('do not make absence claims')
      const policy = queries.find((query) => query.sql.includes('policy_withheld_count'))!
      expect(policy.sql).toContain('WITH RECURSIVE contact_alias')
      expect(policy.sql).toContain('public.contact_merge_redirect')
      expect(policy.sql).toContain('redirect.tenant_id = "p"."tenant_id"')
      expect(policy.sql).toContain('connector_contact_link.tenant_id = "p"."tenant_id"')
      expect(policy.sql).toContain('connector_contact_link.unlinked_at IS NOT NULL')
    } finally {
      await db.destroy()
    }
  })
})

describe('ContactReadGatewayService complete addresses', () => {
  it.each(['list', 'byEmail', 'detail'] as const)(
    'retains every address from both live JSON forms in %s, including beyond sixteen',
    async (mode) => {
      const addresses = Array.from({ length: 20 }, (_, index) => `alias${index}@example.test`)
      const row = {
        ...contactRow({
          contacts: {
            email: [addresses[0]!.toUpperCase(), addresses[1]],
            emails: [
              ...addresses.slice(2).map((value, index) => index % 2 ? value : { label: 'Work', value }),
              { email: addresses[0] },
            ],
          },
        }),
        title_before: null, title_after: null, formality: null,
        created_at: null, updated_at: null, ai_source_eligible: true,
      }
      const { db } = recordingDb([{ rows: [row] }, { rows: [] }])
      try {
        const gateway = new ContactReadGatewayService(db)
        const result = mode === 'list'
          ? await gateway.list({ tenantId: TENANT })
          : mode === 'byEmail'
            ? await gateway.byEmail({ tenantId: TENANT, email: addresses.at(-1)! })
            : await gateway.detail({ tenantId: TENANT, contactId: ERIKA })
        expect(result.contacts).toHaveLength(1)
        expect(result.contacts[0]!.emails).toEqual(addresses)
        if (mode !== 'detail') {
          expect(result.contacts[0]).toMatchObject({ primary_email: addresses[0] })
        }
        if (mode === 'byEmail') {
          expect(result.contacts[0]).toMatchObject({ matched_email: addresses.at(-1) })
        }
      } finally {
        await db.destroy()
      }
    }
  )
})

describe('ContactReadGatewayService observed write version', () => {
  it.each(['list', 'byEmail', 'detail'] as const)(
    'carries the version selected with the authorized contact in %s',
    async (mode) => {
      const row = {
        ...contactRow({ record_version: 17 }),
        title_before: null, title_after: null, formality: null,
        created_at: null, updated_at: null, ai_source_eligible: true,
      }
      const { db, queries } = recordingDb([{ rows: [row] }, { rows: [] }])
      try {
        const gateway = new ContactReadGatewayService(db)
        const result = mode === 'list'
          ? await gateway.list({ tenantId: TENANT })
          : mode === 'byEmail'
            ? await gateway.byEmail({ tenantId: TENANT, email: 'contactb81101e4@example.invalid' })
            : await gateway.detail({ tenantId: TENANT, contactId: ERIKA })
        expect(result.contacts[0]).toMatchObject({ ref: `person:${ERIKA}`, record_version: 17 })
        const selectedRow = queries.find(query => query.sql.includes('SELECT p.id'))!
        expect(selectedRow.sql).toContain('p.record_version')
        expect(selectedRow.sql).toContain('p.tenant_id =')
        expect(selectedRow.parameters).toContain(TENANT)
        // The version comes from the same admitted read, without a later token lookup.
        expect(queries.filter(query => query.sql.includes('p.record_version'))).toHaveLength(1)
      } finally {
        await db.destroy()
      }
    }
  )
})

describe('ContactReadGatewayService.list', () => {
  it('reports the matched population, not the returned window', async () => {
    const { db } = recordingDb([
      {
        rows: [
          contactRow({ id: '11111111-1111-4111-8111-111111111111', first_name: 'Anna' }),
          contactRow({ id: '22222222-2222-4222-8222-222222222222', first_name: 'Erika' }),
          contactRow({ id: '33333333-3333-4333-8333-333333333333', first_name: 'Bert' }),
        ],
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).list({ tenantId: TENANT, count: 2 })
      expect(result.contacts).toHaveLength(2)
      expect(result.matched_person_count).toBe(3)
      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.examined_count).toBe(3)
      // The scan ended well inside its ceiling, so the book was read whole and an empty result
      // would have been an honest negative.
      expect(result.coverage.predicate_exhausted).toBe(true)
      expect(result.coverage.negative_claims_allowed).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('requires every name token to match a whole word, after the SQL overlap prefilter', async () => {
    // The prefilter is an overlap (ANY token) so it hands back rows the request did not ask for;
    // the in-memory check is the AND. "Erika Muster" must not match a different Erika.
    const { db } = recordingDb([
      {
        rows: [
          contactRow({
            id: '11111111-1111-4111-8111-111111111111',
            first_name: 'Erika',
            last_name: 'Berger',
          }),
          contactRow({ id: ERIKA, first_name: 'Erika', last_name: 'Muster' }),
        ],
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).list({
        tenantId: TENANT,
        name: 'Erika Muster',
      })
      expect(result.matched_person_count).toBe(1)
      expect(result.contacts[0]!.ref).toBe(`person:${ERIKA}`)
      expect(result.retrieval.name_tokens).toEqual(['erika', 'muster'])
    } finally {
      await db.destroy()
    }
  })

  it('never matches a name as a fragment of a longer word', async () => {
    const { db } = recordingDb([
      { rows: [contactRow({ first_name: 'Erikana', last_name: 'Musterberg' })] },
    ])

    try {
      const result = await new ContactReadGatewayService(db).list({
        tenantId: TENANT,
        name: 'Erika',
      })
      expect(result.matched_person_count).toBe(0)
      expect(result.coverage.negative_claims_allowed).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('bounds the alternatives list without understating the match count', async () => {
    // The alternatives ride on the envelope, so a name matching forty people must not put forty
    // records there. The count stays truthful; only the list is capped.
    const { db } = recordingDb([
      {
        rows: Array.from({ length: 24 }, (_, index) =>
          contactRow({
            id: `1111111${index % 10}-1111-4111-8111-11111111111${index % 10}`,
            first_name: 'Erika',
            last_name: 'Muster',
          })
        ),
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).list({
        tenantId: TENANT,
        name: 'Erika Muster',
      })
      expect(result.matched_person_count).toBe(24)
      expect(result.matched_alternatives).toHaveLength(10)
    } finally {
      await db.destroy()
    }
  })

  it('names its own stages rather than reporting one opaque number', async () => {
    const { db } = recordingDb([{ rows: [contactRow({})] }])

    try {
      const result = await new ContactReadGatewayService(db).list({ tenantId: TENANT })
      expect(Object.keys(result.stage_timings).sort()).toEqual([
        'book_scan_ms',
        'enrichment_ms',
        'match_ms',
        'pool_wait_ms',
      ])
      for (const value of Object.values(result.stage_timings)) {
        expect(Number.isFinite(value)).toBe(true)
        expect(value).toBeGreaterThanOrEqual(0)
      }
      // A list read runs no satellite statement, and zero means "did not run", never "unknown".
      expect(result.stage_timings.enrichment_ms).toBe(0)
    } finally {
      await db.destroy()
    }
  })
})

describe('ContactReadGatewayService.byEmail', () => {
  it('matches both live shapes of the contacts jsonb by exact normalized equality', async () => {
    const { db } = recordingDb([
      {
        rows: [
          contactRow({
            id: '11111111-1111-4111-8111-111111111111',
            contacts: { emails: [{ label: 'Work', value: 'ContactB81101E4@Example.Invalid' }] },
          }),
          contactRow({
            id: '33333333-3333-4333-8333-333333333333',
            contacts: { email: 'someone.else@example.com' },
          }),
        ],
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).byEmail({
        tenantId: TENANT,
        email: 'contactb81101e4@example.invalid',
      })
      expect(result.contacts).toHaveLength(1)
      expect(result.contacts[0]!.matched_email).toBe('contactb81101e4@example.invalid')
      expect(result.resolution.outcome).toBe('unambiguous')
      expect(result.resolution.matched_person_count).toBe(1)
    } finally {
      await db.destroy()
    }
  })

  it('calls a book with nobody at that address an exhausted scan, not a failed resolution', async () => {
    const { db } = recordingDb([
      { rows: [contactRow({ contacts: { email: 'other@example.com' } })] },
    ])

    try {
      const result = await new ContactReadGatewayService(db).byEmail({
        tenantId: TENANT,
        email: 'nobody@example.com',
      })
      expect(result.contacts).toHaveLength(0)
      // The address resolved verbatim; the book simply holds nobody with it. Reporting that as
      // "unresolved" would turn an answer into a failure.
      expect(result.resolution.outcome).toBe('unambiguous')
      expect(result.coverage.predicate_exhausted).toBe(true)
      expect(result.coverage.negative_claims_allowed).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('refuses an address it cannot normalize instead of matching on the raw text', async () => {
    const { db } = recordingDb()
    try {
      await expect(
        new ContactReadGatewayService(db).byEmail({ tenantId: TENANT, email: 'erika' })
      ).rejects.toThrow(/usable email address/)
    } finally {
      await db.destroy()
    }
  })
})

describe('ContactReadGatewayService.detail', () => {
  it('returns every current affiliation, including more than eight', async () => {
    const { db, queries } = recordingDb([
      {
        rows: [
          {
            id: ERIKA,
            title_before: 'Dr.',
            first_name: 'Erika',
            last_name: 'Muster',
            title_after: null,
            nickname: null,
            formality: 'Sie',
            contacts: {
              email: 'contactb81101e4@example.invalid',
              phone: '+43 1 234',
              notes: 'should not appear',
            },
            created_at: new Date('2026-01-02T10:00:00.000Z'),
            updated_at: new Date('2026-08-01T10:00:00.000Z'),
            ai_source_eligible: true,
          },
        ],
      },
      {
        rows: [
          {
            name: 'Muster & Partner',
            role_title: 'Referentin',
            department: null,
            is_primary: true,
          },
          ...Array.from({ length: 10 }, (_, i) => ({
            name: `Additional ${i}`,
            role_title: null,
            department: null,
            is_primary: false,
          })),
        ],
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).detail({
        tenantId: TENANT,
        contactId: ERIKA,
      })
      expect(result.status).toBe('success')
      const record = result.contacts[0]!
      const personRead = queries.find((query) => query.sql.includes('p.title_before'))!
      expect(personRead.sql).toContain('"p"."deleted_at" is null')
      expect(record.ref).toBe(`person:${ERIKA}`)
      expect(record.display_name).toBe('Dr. Erika Muster')
      expect(record.emails).toEqual(['contactb81101e4@example.invalid'])
      expect(record.companies).toHaveLength(11)
      const companyRead = queries.find((query) => query.sql.includes('contact_company cc'))!
      expect(companyRead.sql).not.toMatch(/LIMIT/i)
      expect(companyRead.sql).toContain('c.tenant_id = cc.tenant_id')
      expect(record.companies.slice(0, 1)).toEqual([
        { name: 'Muster & Partner', role: 'Referentin', department: null, is_primary: true },
      ])
      expect(record.created_at).toBe('2026-01-02T10:00:00.000Z')
      // Free text on the record is not part of a preview projection.
      expect(JSON.stringify(record)).not.toContain('should not appear')
      expect(result.stage_timings.enrichment_ms).toBeGreaterThanOrEqual(0)
    } finally {
      await db.destroy()
    }
  })

  it('reports a reference that names nobody as not_found, and runs no satellite read', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    try {
      const result = await new ContactReadGatewayService(db).detail({
        tenantId: TENANT,
        contactId: ERIKA,
      })
      expect(result.status).toBe('not_found')
      expect(result.contacts).toHaveLength(0)
      expect(result.resolution.outcome).toBe('unresolved')
      expect(queries.some((query) => query.sql.includes('contact_company'))).toBe(false)
    } finally {
      await db.destroy()
    }
  })

  it('withholds an ineligible source-linked Contact from AI detail without reading affiliations', async () => {
    const { db, queries } = recordingDb([
      {
        rows: [
          {
            id: ERIKA,
            title_before: null,
            first_name: 'Erika',
            last_name: 'Muster',
            title_after: null,
            nickname: null,
            formality: null,
            contacts: { email: 'erika@example.test' },
            created_at: null,
            updated_at: null,
            ai_source_eligible: false,
          },
        ],
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).detail({
        tenantId: TENANT,
        contactId: ERIKA,
      })
      expect(result.status).toBe('not_found')
      expect(result.contacts).toEqual([])
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(result.limitations.join(' ')).toContain('linked generic source is unavailable')
      expect(queries.some((query) => query.sql.includes('contact_company'))).toBe(false)
    } finally {
      await db.destroy()
    }
  })
})

describe('ContactReadGatewayService.list: "raise count" is said only where it works', () => {
  it('names the count that would reach the rest when one exists', async () => {
    const { db } = recordingDb([
      {
        rows: Array.from({ length: 12 }, (_, index) =>
          contactRow({
            id: `1111111${index.toString().padStart(2, '0')}-1111-4111-8111-111111111111`,
          })
        ),
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).list({ tenantId: TENANT, count: 2 })
      expect(result.limitations.join(' ')).toContain('raise count to 12')
    } finally {
      await db.destroy()
    }
  })

  it('stops saying it above the page ceiling, where no value of count reaches the rest', async () => {
    // The book is scanned to 500 and served 100 at most, so above 100 matches "raise count" was
    // advice the server could not honour at any value (doc 53B point 12). The name filter is the
    // only selector that shrinks this predicate, so that is what the read names instead.
    const { db } = recordingDb([
      {
        rows: Array.from({ length: 140 }, (_, index) =>
          contactRow({ id: `2${index.toString().padStart(7, '0')}-1111-4111-8111-111111111111` })
        ),
      },
    ])

    try {
      const result = await new ContactReadGatewayService(db).list({ tenantId: TENANT, count: 100 })
      const said = result.limitations.join(' ')
      expect(result.contacts).toHaveLength(100)
      expect(said).toContain('at most 100 per call')
      expect(said).toContain('narrow by name')
      expect(said).not.toContain('raise count')
    } finally {
      await db.destroy()
    }
  })
})

it('keeps creation filters and ordering across contact pages, including timestamp ties', async () => {
  const newest = { ...contactRow({}), created_at: '2026-10-01T00:00:00.123456Z' }
  const second = { ...newest, id: '11111111-1111-4111-8111-111111111111' }
  const { db, queries } = recordingDb([{ rows: [newest, second] }, { rows: [second] }])
  try {
    const reader = new ContactReadGatewayService(db)
    const request = { tenantId: TENANT, userId: ERIKA, count: 1, createdOrder: 'desc' as const,
      createdAt: [{ comparison: 'gte' as const, value: '2026-09-01T00:00:00Z' }] }
    const first = await reader.list(request)
    const cursor = first.continuation.token!
    expect(first.contacts[0]?.created_at).toBe(newest.created_at)
    await expect(reader.list({ ...request, createdAt: undefined, cursor })).rejects.toMatchObject({ code: 'stale_cursor' })
    const last = await reader.list({ ...request, cursor })
    expect(last.contacts.map(contact => contact.ref)).toEqual(['person:' + second.id])
    const pages = queries.filter(q => q.sql.includes('SELECT p.id'))
    expect(pages).toHaveLength(2)
    for (const page of pages) {
      expect(page.sql).toContain('p.created_at >= ')
      expect(page.sql).toContain('ORDER BY p.created_at DESC, p.id DESC')
      expect(page.sql).toContain('connector_contact_link')
      expect(page.parameters).toContain(TENANT)
    }
    expect(pages[1]!.sql).toContain('(p.created_at, p.id) <')
    expect(pages[1]!.parameters).toContain(newest.created_at)
  } finally { await db.destroy() }
})
