import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import { ContactRelationError, ContactRelationWriteService } from './ContactRelationWriteService'
import { resetEmploymentSchemaCache } from './employmentSchema'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000002'
const ada = '00000000-0000-4000-8000-00000000000a'
const grace = '00000000-0000-4000-8000-00000000000b'
const company = '00000000-0000-4000-8000-0000000000c1'
const link = '00000000-0000-4000-8000-0000000000d1'
const hat = '00000000-0000-4000-8000-0000000000e1'
const edge = '00000000-0000-4000-8000-0000000000f1'

type Respond = (query: CompiledQuery) => { rows: unknown[] } | Error
type Handler = [RegExp, Respond]

function unique(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
  })
}

/** Kysely over a scripted connection: the first handler whose pattern matches answers. */
function fakeDb(handlers: Handler[]) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        for (const [pattern, respond] of handlers) {
          if (!pattern.test(query.sql)) continue
          const result = respond(query)
          if (result instanceof Error) throw result
          return result
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const matching = (pattern: RegExp) => statements.filter((query) => pattern.test(query.sql))
  return { db, statements, matching }
}

function request(role = 'user', tenantId: string | null = tenant) {
  return {
    tenantId: tenantId ?? undefined,
    tenantRole: role,
    user: { id: actor, tenant_role: role },
    headers: {},
  } as unknown as FastifyRequest
}

const LOCK =
  /FROM public\.contact WHERE tenant_id = \$1::uuid AND id = \$2::uuid\s+FOR NO KEY UPDATE/
/** Every contact exists in the tenant and is active unless listed. */
function contacts(missing: string[] = [], trashed: string[] = []): Handler {
  return [
    LOCK,
    (query) => {
      const id = String(query.parameters[1])
      if (missing.includes(id)) return { rows: [] }
      return { rows: [{ id, deleted_at: trashed.includes(id) ? new Date() : null }] }
    },
  ]
}

function service(handlers: Handler[]) {
  const fake = fakeDb(handlers)
  const audit = vi.fn(async () => {})
  return { ...fake, audit, writes: new ContactRelationWriteService(fake.db, audit) }
}

async function rejection(promise: Promise<unknown>): Promise<ContactRelationError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(ContactRelationError)
  return error as ContactRelationError
}

const relationRow = {
  id: edge,
  contact_id: ada,
  related_contact_id: grace,
  type: 'introduced_by',
  weight: 0.5,
  notes: 'At the fair',
  source_interaction_id: null,
  created_at: new Date('2026-09-01T00:00:00Z'),
  updated_at: new Date('2026-09-01T00:00:00Z'),
  version: '20260901000000000000',
}

const linkRow = {
  id: link,
  contact_id: ada,
  company_id: company,
  role: 'Broker',
  department: null,
  email: null,
  phone: null,
  is_primary: true,
  is_current: true,
  started_at: '2024-03-01',
  ended_at: null,
  created_at: new Date('2024-03-01T00:00:00Z'),
  updated_at: new Date('2024-03-01T00:00:00Z'),
  version: '20240301000000000000',
}

describe('contact relationship writes: actor and tenant', () => {
  it('needs an authenticated tenant and a writing role; the tenant never comes from input', async () => {
    const { writes, statements } = service([contacts()])
    expect((await rejection(writes.removeHat(request('user', null), ada, hat))).code).toBe(
      'unauthorized'
    )
    expect((await rejection(writes.removeHat(request('viewer'), ada, hat))).code).toBe('forbidden')
    expect(statements).toHaveLength(0)
  })

  it('refuses a contact outside the tenant or in Trash before touching a link', async () => {
    const missing = service([contacts([ada])])
    expect((await rejection(missing.writes.removeHat(request(), ada, hat))).code).toBe('not_found')
    const trashed = service([contacts([], [ada])])
    const error = await rejection(trashed.writes.removeHat(request(), ada, hat))
    expect(error.code).toBe('contact_in_trash')
    expect(error.status).toBe(409)
    expect(trashed.matching(/contact_hats/)).toHaveLength(0)
  })
})

describe('recorded person relations', () => {
  it('locks both people in the tenant (in id order) and stores the edge as sent', async () => {
    const { writes, matching, audit } = service([
      contacts(),
      [/INSERT INTO public\.contact_relation/, () => ({ rows: [relationRow] })],
    ])
    const row = await writes.createContactRelation(request(), {
      contact_id: grace,
      related_contact_id: ada,
      type: 'introduced_by',
      notes: null,
    })
    expect(row.id).toBe(edge)
    const locks = matching(LOCK)
    expect(locks.map((query) => query.parameters)).toEqual([
      [tenant, ada],
      [tenant, grace],
    ])
    const insert = matching(/INSERT INTO public\.contact_relation/)[0]!
    // No strength was given: stored as not rated (null), never an invented 0.5.
    expect(insert.parameters.slice(0, 5)).toEqual([grace, ada, 'introduced_by', null, null])
    expect(insert.parameters.at(-1)).toBe(tenant)
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: tenant, actorId: actor }),
      expect.objectContaining({ action: 'create', entityType: 'contact_relation', entityId: edge })
    )
  })

  it('refuses a self relation, an unknown person and an existing edge honestly', async () => {
    const self = service([contacts()])
    expect(
      (
        await rejection(
          self.writes.createContactRelation(request(), {
            contact_id: ada,
            related_contact_id: ada.toUpperCase(),
            type: 'collaborator',
          })
        )
      ).code
    ).toBe('self_relation')
    expect(self.statements).toHaveLength(0)

    const foreign = service([contacts([grace])])
    expect(
      (
        await rejection(
          foreign.writes.createContactRelation(request(), {
            contact_id: ada,
            related_contact_id: grace,
            type: 'referred_by',
          })
        )
      ).code
    ).toBe('not_found')
    expect(foreign.matching(/INSERT INTO/)).toHaveLength(0)

    const duplicate = service([contacts(), [/INSERT INTO public\.contact_relation/, unique]])
    const error = await rejection(
      duplicate.writes.createContactRelation(request(), {
        contact_id: ada,
        related_contact_id: grace,
        type: 'referred_by',
      })
    )
    expect(error.code).toBe('relation_exists')
    expect(error.status).toBe(409)
  })

  it('treats collaborator as one relation in both directions', async () => {
    const { writes, matching } = service([
      contacts(),
      [/type = 'collaborator'/, () => ({ rows: [{ id: edge }] })],
    ])
    const error = await rejection(
      writes.createContactRelation(request(), {
        contact_id: ada,
        related_contact_id: grace,
        type: 'collaborator',
      })
    )
    expect(error.code).toBe('relation_exists')
    expect(error.relationId).toBe(edge)
    expect(matching(/type = 'collaborator'/)[0]!.parameters.slice(0, 3)).toEqual([
      tenant,
      grace,
      ada,
    ])
    expect(matching(/INSERT INTO/)).toHaveLength(0)
  })

  it('turns the stored edge around, clears the note, and keeps its id', async () => {
    const { writes, matching, audit } = service([
      contacts(),
      [/FROM public\.contact_relation\s+WHERE tenant_id/, () => ({ rows: [relationRow] })],
      [
        /UPDATE public\.contact_relation/,
        () => ({
          rows: [{ ...relationRow, contact_id: grace, related_contact_id: ada, notes: null }],
        }),
      ],
    ])
    await writes.updateContactRelation(request(), edge, {
      contact_id: grace,
      related_contact_id: ada,
      notes: null,
      expected_version: relationRow.version,
    })
    const update = matching(/UPDATE public\.contact_relation/)[0]!
    expect(update.parameters.slice(0, 5)).toEqual([grace, ada, 'introduced_by', 0.5, null])
    expect(update.parameters.slice(5)).toEqual([tenant, edge])
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        action: 'update',
        revisions: [
          expect.objectContaining({
            before: expect.objectContaining({ contact_id: ada, notes: 'At the fair' }),
            after: expect.objectContaining({ contact_id: grace, notes: null }),
          }),
        ],
      })
    )
  })

  it('refuses a different pair and a stale version without writing', async () => {
    const handlers: Handler[] = [
      contacts(),
      [/FROM public\.contact_relation\s+WHERE tenant_id/, () => ({ rows: [relationRow] })],
    ]
    const pair = service(handlers)
    expect(
      (
        await rejection(
          pair.writes.updateContactRelation(request(), edge, {
            contact_id: ada,
            related_contact_id: company,
          })
        )
      ).code
    ).toBe('pair_mismatch')
    const stale = service(handlers)
    expect(
      (
        await rejection(
          stale.writes.updateContactRelation(request(), edge, {
            notes: 'x',
            expected_version: '1',
          })
        )
      ).code
    ).toBe('stale')
    expect([
      ...pair.matching(/UPDATE public\./),
      ...stale.matching(/UPDATE public\./),
    ]).toHaveLength(0)
  })

  it('deletes the original edge only inside the tenant', async () => {
    const found = service([
      contacts(),
      [/FROM public\.contact_relation\s+WHERE tenant_id/, () => ({ rows: [relationRow] })],
    ])
    await found.writes.deleteContactRelation(request(), edge)
    const del = found.matching(/DELETE FROM public\.contact_relation/)[0]!
    expect(del.parameters).toEqual([tenant, edge])
    const missing = service([contacts()])
    expect((await rejection(missing.writes.deleteContactRelation(request(), edge))).code).toBe(
      'not_found'
    )
  })
})

describe('employment links', () => {
  it('assigns a current link; primary is cleared on this person only', async () => {
    const { writes, matching } = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [/INSERT INTO public\.contact_company/, () => ({ rows: [linkRow] })],
    ])
    await writes.assignCompany(request(), ada, {
      company_id: company,
      role: 'Broker',
      is_primary: true,
      started_at: '2024-03-01',
    })
    const clear = matching(/UPDATE public\.contact_company SET is_primary = false/)[0]!
    expect(clear.sql).toMatch(/contact_id = \$2::uuid/)
    expect(clear.sql).not.toMatch(/company_id/)
    expect(clear.parameters.slice(0, 2)).toEqual([tenant, ada])
    const insert = matching(/INSERT INTO public\.contact_company/)[0]!
    expect(insert.parameters).toEqual([
      ada,
      company,
      'Broker',
      null,
      null,
      null,
      true,
      '2024-03-01',
      tenant,
    ])
  })

  it('answers an existing link with already_linked or, once ended, rejoin_needs_history', async () => {
    resetEmploymentSchemaCache()
    const current = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [/FROM public\.contact_company WHERE tenant_id/, () => ({ rows: [linkRow] })],
    ])
    const already = await rejection(
      current.writes.assignCompany(request(), ada, { company_id: company })
    )
    expect([already.code, already.relationId, already.status]).toEqual([
      'already_linked',
      link,
      409,
    ])
    const ended = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [
        /FROM public\.contact_company WHERE tenant_id/,
        () => ({ rows: [{ ...linkRow, is_current: false }] }),
      ],
    ])
    const rejoin = await rejection(
      ended.writes.assignCompany(request(), ada, { company_id: company, is_primary: true })
    )
    expect([rejoin.code, rejoin.relationId]).toEqual(['rejoin_needs_history', link])
    // Nothing was changed on the way to the refusal.
    expect(ended.matching(/UPDATE public\.|INSERT INTO/)).toHaveLength(0)

    const foreign = service([contacts()])
    expect(
      (await rejection(foreign.writes.assignCompany(request(), ada, { company_id: company }))).code
    ).toBe('not_found')
  })

  it('records a second employment after an ended one once employment history exists', async () => {
    resetEmploymentSchemaCache()
    const rejoin = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [
        /FROM public\.contact_company WHERE tenant_id/,
        () => ({ rows: [{ id: link, is_current: false }] }),
      ],
      [/person_company_current_once_idx/, () => ({ rows: [{ ready: true }] })],
      [/INSERT INTO public\.contact_company/, () => ({ rows: [{ id: 'new-link' }] })],
    ])
    const row = await rejoin.writes.assignCompany(request(), ada, { company_id: company })
    expect(row.id).toBe('new-link')
    // The ended employment is left as it was: history, not overwritten.
    expect(rejoin.matching(/UPDATE public\.contact_company/)).toHaveLength(0)
    expect(rejoin.matching(/INSERT INTO public\.contact_company/)).toHaveLength(1)
    expect(rejoin.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
    resetEmploymentSchemaCache()
  })

  it('ensures a current company link for a server-resolved principal and is retry-safe', async () => {
    const principal = {
      tenantId: tenant,
      principalId: actor,
      tenantRole: 'user',
      actorContext: {
        traceId: 'chat-trace',
        actorType: 'ai_employee' as const,
        actorId: 'agent-not-authority',
        source: 'canonical-agent',
      },
    }
    const linked = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [/FROM public\.contact_company WHERE tenant_id/, () => ({ rows: [linkRow] })],
    ])

    const first = await linked.writes.ensureCompanyForPrincipal(principal, ada, {
      company_id: company,
    })
    const retry = await linked.writes.ensureCompanyForPrincipal(principal, ada, {
      company_id: company,
    })

    expect(first).toEqual(linkRow)
    expect(retry).toEqual(linkRow)
    expect(linked.matching(/INSERT INTO public\.contact_company/)).toHaveLength(0)
    expect(linked.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(0)
    expect(linked.audit).not.toHaveBeenCalled()
    expect(linked.matching(LOCK).map((query) => query.parameters)).toEqual([
      [tenant, ada],
      [tenant, ada],
    ])
  })

  it('promotes an existing current link when requested and does so only once on retry', async () => {
    const principal = {
      tenantId: tenant,
      principalId: actor,
      tenantRole: 'user',
      actorContext: {
        traceId: 'chat-trace',
        actorType: 'ai_employee' as const,
        actorId: 'agent-not-authority',
        source: 'canonical-agent',
      },
    }
    let existing = { ...linkRow, is_primary: false }
    const ensured = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [/FROM public\.contact_company WHERE tenant_id/, () => ({ rows: [existing] })],
      [/UPDATE public\.contact_company SET is_primary = false/, () => ({ rows: [] })],
      [
        /UPDATE public\.contact_company\s+SET is_primary = true/,
        () => {
          existing = { ...existing, is_primary: true }
          return { rows: [existing] }
        },
      ],
    ])

    const first = await ensured.writes.ensureCompanyForPrincipal(principal, ada, {
      company_id: company,
      is_primary: true,
    })
    const retry = await ensured.writes.ensureCompanyForPrincipal(principal, ada, {
      company_id: company,
      is_primary: true,
    })

    expect(first).toMatchObject({ id: link, is_primary: true })
    expect(retry).toEqual(first)
    expect(ensured.matching(/UPDATE public\.contact_company\s+SET is_primary = true/)).toHaveLength(
      1
    )
    expect(ensured.matching(/UPDATE public\.contact_company SET is_primary = false/)).toHaveLength(
      1
    )
    expect(ensured.audit).toHaveBeenCalledTimes(1)
    expect(ensured.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: tenant, actorType: 'user', actorId: actor }),
      expect.objectContaining({ action: 'update', entityType: 'contact_company', entityId: link })
    )
  })

  it.each([true,false])('source-backed filling preserves another primary=%s under the contact lock', async otherPrimary => {
    const principal={tenantId:tenant,principalId:actor,tenantRole:'user',
      actorContext:{traceId:'chat-trace',actorType:'user' as const,actorId:actor,source:'canonical-agent'}}
    const current={...linkRow,is_primary:false}
    const ensured=service([
      contacts(),
      [/SELECT id FROM public\.contact_company/,()=>({rows:otherPrimary ? [{id:'other-link'}] : []})],
      [/SELECT id FROM public\.company/,()=>({rows:[{id:company}]})],
      [/FROM public\.contact_company WHERE tenant_id/,()=>({rows:[current]})],
      [/UPDATE public\.contact_company SET is_primary = false/,()=>({rows:[]})],
      [/UPDATE public\.contact_company\s+SET is_primary = true/,()=>({rows:[{...current,is_primary:true}]})],
    ])
    const result=await ensured.writes.ensureCompanyForPrincipal(principal,ada,
      {company_id:company,is_primary:true},{preserveOtherPrimary:true})
    expect(result.is_primary).toBe(!otherPrimary)
    expect(ensured.matching(/UPDATE public\.contact_company SET is_primary = false/)).toHaveLength(otherPrimary ? 0 : 1)
    const lockIndex=ensured.statements.findIndex(query=>LOCK.test(query.sql))
    const checkIndex=ensured.statements.findIndex(query=>/SELECT id FROM public\.contact_company/.test(query.sql))
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(checkIndex).toBeGreaterThan(lockIndex)
  })

  it('adds a company from generic Chat without replacing existing links or their primary flags', async () => {
    const principal = {
      tenantId: tenant, principalId: actor, tenantRole: 'user',
      actorContext: { traceId: 'chat-trace', actorType: 'user' as const, actorId: actor, source: 'canonical-agent' },
    }
    const added = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [/FROM public\.contact_company WHERE tenant_id/, () => ({ rows: [] })],
      [/INSERT INTO public\.contact_company/, () => ({ rows: [{ ...linkRow, is_primary: false }] })],
    ])
    await added.writes.ensureCompanyForPrincipal(principal, ada, { company_id: company })
    const insert = added.matching(/INSERT INTO public\.contact_company/)[0]!
    expect(insert.parameters[6]).toBe(false)
    expect(added.matching(/UPDATE public\.contact_company|DELETE FROM public\.contact_company/)).toHaveLength(0)
  })

  it('creates and audits a new principal company link as the requesting user', async () => {
    const principal = {
      tenantId: tenant,
      principalId: actor,
      tenantRole: 'admin',
      actorContext: {
        traceId: 'chat-trace',
        actorType: 'ai_employee' as const,
        actorId: 'agent-not-authority',
        source: 'canonical-agent',
      },
    }
    const created = service([
      contacts(),
      [/SELECT id FROM public\.company/, () => ({ rows: [{ id: company }] })],
      [/FROM public\.contact_company WHERE tenant_id/, () => ({ rows: [] })],
      [/INSERT INTO public\.contact_company/, () => ({ rows: [linkRow] })],
    ])

    const result = await created.writes.ensureCompanyForPrincipal(principal, ada, {
      company_id: company,
      is_primary: true,
    })

    expect(result).toEqual(linkRow)
    expect(created.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: tenant, actorType: 'user', actorId: actor }),
      expect.objectContaining({ action: 'create', entityType: 'contact_company', entityId: link })
    )
    expect(created.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
    expect(created.matching(/UPDATE public.contact SET updated_at/)[0]!.parameters).toEqual([
      tenant,
      ada,
    ])
    expect(created.matching(/UPDATE public.contact SET updated_at/)[0]!.sql).not.toContain(
      'record_version'
    )
    expect(created.matching(/INSERT INTO public\.contact_company/)[0]?.parameters.at(-1)).toBe(
      tenant
    )
  })

  it('refuses missing or read-only principal authority before querying a company', async () => {
    const { writes, statements } = service([])
    const actorContext = {
      traceId: 'chat-trace',
      actorType: 'user' as const,
      actorId: actor,
      source: 'canonical-agent',
    }

    expect(
      (
        await rejection(
          writes.ensureCompanyForPrincipal(
            { tenantId: tenant, principalId: '', tenantRole: 'user', actorContext },
            ada,
            { company_id: company }
          )
        )
      ).code
    ).toBe('unauthorized')
    expect(
      (
        await rejection(
          writes.ensureCompanyForPrincipal(
            { tenantId: tenant, principalId: actor, tenantRole: 'viewer', actorContext },
            ada,
            { company_id: company }
          )
        )
      ).code
    ).toBe('forbidden')
    expect(statements).toHaveLength(0)
  })

  it('refuses a foreign contact or company through the principal seam', async () => {
    const principal = {
      tenantId: tenant,
      principalId: actor,
      tenantRole: 'admin',
      actorContext: {
        traceId: 'chat-trace',
        actorType: 'user' as const,
        actorId: actor,
        source: 'canonical-agent',
      },
    }
    const foreignContact = service([])
    expect(
      (
        await rejection(
          foreignContact.writes.ensureCompanyForPrincipal(principal, ada, {
            company_id: company,
          })
        )
      ).code
    ).toBe('not_found')
    expect(foreignContact.matching(/FROM public\.company/)).toHaveLength(0)

    const foreignCompany = service([contacts()])
    expect(
      (
        await rejection(
          foreignCompany.writes.ensureCompanyForPrincipal(principal, ada, {
            company_id: company,
          })
        )
      ).code
    ).toBe('not_found')
    expect(foreignCompany.matching(/INSERT INTO public\.contact_company/)).toHaveLength(0)
  })

  const lockLink = (row: Record<string, unknown>): Handler => [
    /current_date::text AS today/,
    () => ({ rows: [{ ...row, today: '2026-09-19' }] }),
  ]

  describe('principal company link adapters', () => {
    const principal = {
      tenantId: tenant,
      principalId: actor,
      tenantRole: 'user',
      actorContext: {
        traceId: 'principal-relation-trace',
        actorType: 'ai_employee' as const,
        actorId: 'agent-not-authority',
        source: 'canonical-agent',
      },
    }
    const mutate = (
      writes: ContactRelationWriteService,
      operation: 'update' | 'end',
      authority = principal
    ) =>
      operation === 'update'
        ? writes.updateCompanyLinkForPrincipal(authority, ada, link, {
            role: 'Director',
            expected_version: linkRow.version,
          })
        : writes.endCompanyLinkForPrincipal(
            authority,
            ada,
            { linkId: link },
            { expected_version: linkRow.version }
          )

    it.each(['update', 'end'] as const)(
      'rejects missing or read-only %s authority before querying',
      async (operation) => {
        const fake = service([])
        for (const [authority, code] of [
          [{ ...principal, tenantId: '' }, 'unauthorized'],
          [{ ...principal, principalId: '' }, 'unauthorized'],
          [{ ...principal, tenantRole: 'viewer' }, 'forbidden'],
        ] as const) {
          expect((await rejection(mutate(fake.writes, operation, authority))).code).toBe(code)
        }
        expect(fake.statements).toHaveLength(0)
        expect(fake.audit).not.toHaveBeenCalled()
      }
    )

    it.each(['update', 'end'] as const)(
      'keeps %s contact, tenant, link and version boundaries',
      async (operation) => {
        for (const [handlers, code] of [
          [[contacts([ada])], 'not_found'],
          [[contacts([], [ada])], 'contact_in_trash'],
          [[contacts()], 'not_found'],
          [[contacts(), lockLink({ ...linkRow, version: 'changed' })], 'stale'],
        ] as Array<[Handler[], string]>) {
          const fake = service(handlers)
          expect((await rejection(mutate(fake.writes, operation))).code).toBe(code)
          expect(fake.matching(LOCK)[0]!.parameters).toEqual([tenant, ada])
          for (const query of fake.matching(/current_date::text AS today/)) {
            expect(query.sql).toMatch(
              /WHERE tenant_id = \$1::uuid AND contact_id = \$2::uuid\s+AND id = \$3::uuid\s+FOR UPDATE/
            )
            expect(query.parameters).toEqual([tenant, ada, link])
          }
          expect(fake.matching(/UPDATE public\.|INSERT INTO|DELETE FROM/)).toHaveLength(0)
          expect(fake.audit).not.toHaveBeenCalled()
        }
      }
    )

    it.each(['user', 'admin'])(
      'shares request update SQL, locks, revision and audit for a %s principal',
      async (tenantRole) => {
        const after = { ...linkRow, role: 'Director', department: 'Sales' }
        const fixtures = () =>
          service([
            contacts(),
            lockLink({ ...linkRow, is_primary: false }),
            [/SET role_title/, () => ({ rows: [after] })],
          ])
        const byRequest = fixtures()
        const byPrincipal = fixtures()
        const input = {
          role: 'Director',
          department: 'Sales',
          is_primary: true,
          expected_version: linkRow.version,
        }
        await byRequest.writes.updateCompanyLink(request(tenantRole), ada, link, input)
        expect(
          await byPrincipal.writes.updateCompanyLinkForPrincipal(
            { ...principal, tenantRole },
            ada,
            link,
            input
          )
        ).toEqual(after)
        expect(byPrincipal.statements).toEqual(byRequest.statements)
        expect(
          byPrincipal.matching(/UPDATE public\.contact_company SET is_primary = false/)
        ).toHaveLength(1)
        expect(byPrincipal.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
        expect(byPrincipal.audit).toHaveBeenCalledTimes(1)
        expect(byPrincipal.audit).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            tenantId: tenant,
            actorType: 'user',
            actorId: actor,
            traceId: principal.actorContext.traceId,
          }),
          expect.objectContaining({
            action: 'update',
            revisions: [
              expect.objectContaining({
                op: 'U',
                before: expect.objectContaining({ id: link, is_primary: false }),
                after: expect.objectContaining(after),
              }),
            ],
          })
        )
      }
    )

    it('keeps an unchanged principal update stable without clearing other primary links', async () => {
      const fake = service([contacts(), lockLink(linkRow)])
      expect(
        await fake.writes.updateCompanyLinkForPrincipal(principal, ada, link, {
          role: linkRow.role,
          expected_version: linkRow.version,
        })
      ).toEqual(linkRow)
      expect(fake.matching(/UPDATE public\./)).toHaveLength(0)
      expect(fake.audit).not.toHaveBeenCalled()
    })

    it('replays exactly reached principal update state without a second write or audit', async () => {
      const reached = {
        ...linkRow,
        role: 'Director',
        department: null,
        email: null,
        phone: '123',
        is_primary: false,
        version: 'changed',
      }
      const fake = service([contacts(), lockLink(reached)])
      const input = {
        role: 'Director',
        department: null,
        email: null,
        phone: '123',
        is_primary: false,
        started_at: reached.started_at,
        ended_at: null,
        expected_version: linkRow.version,
      }
      expect(await fake.writes.updateCompanyLinkForPrincipal(principal, ada, link, input)).toEqual(
        reached
      )
      expect(
        (await rejection(fake.writes.updateCompanyLink(request(), ada, link, input))).code
      ).toBe('stale')
      for (const mismatch of [
        { ...input, role: 'Broker' },
        { ...input, department: 'Sales' },
        { ...input, email: 'different@example.com' },
        { ...input, phone: null },
        { ...input, is_primary: true },
        { ...input, started_at: '2025-01-01' },
        { expected_version: linkRow.version },
      ]) {
        expect(
          (
            await rejection(
              fake.writes.updateCompanyLinkForPrincipal(principal, ada, link, mismatch)
            )
          ).code
        ).toBe('stale')
      }
      expect(fake.matching(/UPDATE public\.|INSERT INTO|DELETE FROM/)).toHaveLength(0)
      expect(fake.audit).not.toHaveBeenCalled()
    })

    it.each([undefined, '2026-09-19'] as const)(
      'replays only the exact ended state for ended_at %s',
      async (ended_at) => {
        const reached = {
          ...linkRow,
          is_current: false,
          is_primary: false,
          ended_at: '2026-09-19',
          version: 'changed',
        }
        const fake = service([contacts(), lockLink(reached)])
        const input = { ended_at, expected_version: linkRow.version }
        expect(
          await fake.writes.endCompanyLinkForPrincipal(principal, ada, { linkId: link }, input)
        ).toEqual(reached)
        expect(
          (await rejection(fake.writes.endCompanyLink(request(), ada, { linkId: link }, input)))
            .code
        ).toBe('stale')
        expect(
          (
            await rejection(
              fake.writes.endCompanyLink(
                request(),
                ada,
                { linkId: link },
                { ended_at, expected_version: reached.version }
              )
            )
          ).code
        ).toBe('link_ended')
        for (const row of [
          { ...reached, ended_at: '2026-09-18' },
          { ...reached, is_primary: true },
          { ...reached, is_current: true },
        ]) {
          const mismatch = service([contacts(), lockLink(row)])
          expect(
            (
              await rejection(
                mismatch.writes.endCompanyLinkForPrincipal(principal, ada, { linkId: link }, input)
              )
            ).code
          ).toBe('stale')
          expect(mismatch.matching(/UPDATE public\./)).toHaveLength(0)
          expect(mismatch.audit).not.toHaveBeenCalled()
        }
        expect(fake.matching(/UPDATE public\.|INSERT INTO|DELETE FROM/)).toHaveLength(0)
        expect(fake.audit).not.toHaveBeenCalled()
      }
    )

    it.each([
      [{ linkId: link }, undefined, '2026-09-19'],
      [
        { companyId: company },
        { ended_at: '2026-08-31', expected_version: linkRow.version },
        '2026-08-31',
      ],
    ] as const)(
      'shares the request end transaction for selector %j',
      async (where, input, endedAt) => {
        const after = { ...linkRow, is_current: false, is_primary: false, ended_at: endedAt }
        const fixtures = () =>
          service([
            contacts(),
            lockLink(linkRow),
            [/SET is_current = false/, () => ({ rows: [after] })],
          ])
        const byRequest = fixtures()
        const byPrincipal = fixtures()
        await byRequest.writes.endCompanyLink(request(), ada, where, input)
        expect(
          await byPrincipal.writes.endCompanyLinkForPrincipal(principal, ada, where, input)
        ).toEqual(after)
        expect(byPrincipal.statements).toEqual(byRequest.statements)
        expect(byPrincipal.matching(/SET is_current = false/)[0]!.parameters).toEqual([
          endedAt,
          tenant,
          link,
        ])
        expect(byPrincipal.matching(/DELETE/)).toHaveLength(0)
        expect(byPrincipal.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
        expect(byPrincipal.audit).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ tenantId: tenant, actorType: 'user', actorId: actor }),
          expect.objectContaining({
            action: 'update',
            revisions: [
              expect.objectContaining({
                op: 'U',
                before: expect.objectContaining(linkRow),
                after: expect.objectContaining(after),
              }),
            ],
          })
        )
      }
    )
  })

  it('edits one link in place and makes it the primary by clearing the others', async () => {
    const { writes, matching, audit } = service([
      contacts(),
      lockLink({ ...linkRow, is_primary: false }),
      [/UPDATE public\.contact_company\s+SET role_title/, () => ({ rows: [linkRow] })],
    ])
    await writes.updateCompanyLink(request(), ada, link, {
      department: 'Sales',
      email: 'jm@example.com',
      is_primary: true,
      started_at: '2023-01-01',
    })
    const clear = matching(/UPDATE public\.contact_company SET is_primary = false/)[0]!
    expect(clear.parameters).toEqual([tenant, ada, link, link])
    const update = matching(/SET role_title/)[0]!
    expect(update.parameters).toEqual([
      'Broker',
      'Sales',
      'jm@example.com',
      null,
      '2023-01-01',
      null,
      true,
      tenant,
      link,
    ])
    expect(audit).toHaveBeenCalledTimes(1)
    expect(matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
  })

  it('keeps unchanged association edits version-stable after checking the supplied token', async () => {
    const unchanged = service([contacts(), lockLink(linkRow)])
    expect(
      await unchanged.writes.updateCompanyLink(request(), ada, link, {
        role: linkRow.role,
        is_primary: true,
        expected_version: linkRow.version,
      })
    ).toMatchObject({ id: link })
    expect(unchanged.matching(/UPDATE public\./)).toHaveLength(0)
    expect(unchanged.audit).not.toHaveBeenCalled()
    expect(
      (
        await rejection(
          unchanged.writes.updateCompanyLink(request(), ada, link, {
            role: linkRow.role,
            expected_version: 'stale',
          })
        )
      ).code
    ).toBe('stale')
  })

  it('keeps ending, periods and primary honest while editing', async () => {
    const current = () => service([contacts(), lockLink(linkRow)])
    const ended = () =>
      service([
        contacts(),
        lockLink({ ...linkRow, is_current: false, is_primary: false, ended_at: '2025-01-31' }),
      ])
    const cases: Array<[ReturnType<typeof service>, Record<string, unknown>, string]> = [
      [current(), { ended_at: '2025-01-31' }, 'link_current'],
      [ended(), { is_primary: true }, 'link_ended'],
      [ended(), { started_at: '2025-06-01' }, 'invalid_period'],
      [current(), { role: 'x', expected_version: '1' }, 'stale'],
    ]
    for (const [fake, input, code] of cases) {
      expect(
        (await rejection(fake.writes.updateCompanyLink(request(), ada, link, input))).code
      ).toBe(code)
      expect(fake.matching(/UPDATE public\./)).toHaveLength(0)
    }
    // An ended link may carry an unknown end.
    const unknownEnd = service([
      contacts(),
      lockLink({ ...linkRow, is_current: false, is_primary: false, ended_at: '2025-01-31' }),
      [/SET role_title/, () => ({ rows: [linkRow] })],
    ])
    await unknownEnd.writes.updateCompanyLink(request(), ada, link, { ended_at: null })
    expect(unknownEnd.matching(/SET role_title/)[0]!.parameters[5]).toBeNull()
  })

  it('ends a link as history: not current, not primary, ended today unless a date is given', async () => {
    const { writes, matching } = service([
      contacts(),
      lockLink(linkRow),
      [/SET is_current = false/, () => ({ rows: [{ ...linkRow, is_current: false }] })],
    ])
    await writes.endCompanyLink(request(), ada, { linkId: link })
    const end = matching(/SET is_current = false/)[0]!
    expect(end.sql).toMatch(/is_primary = false/)
    expect(end.parameters).toEqual(['2026-09-19', tenant, link])
    expect(matching(/DELETE/)).toHaveLength(0)
    expect(matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)

    const byCompany = service([
      contacts(),
      lockLink(linkRow),
      [/SET is_current = false/, () => ({ rows: [linkRow] })],
    ])
    await byCompany.writes.endCompanyLink(request(), ada, { companyId: company }, {})
    const lock = byCompany.matching(/current_date::text AS today/)[0]!
    expect(lock.sql).toMatch(/company_id = \$3::uuid/)
    expect(lock.parameters).toEqual([tenant, ada, company])

    const already = service([contacts(), lockLink({ ...linkRow, is_current: false })])
    expect(
      (await rejection(already.writes.endCompanyLink(request(), ada, { linkId: link }))).code
    ).toBe('link_ended')
    const early = service([contacts(), lockLink(linkRow)])
    expect(
      (
        await rejection(
          early.writes.endCompanyLink(request(), ada, { linkId: link }, { ended_at: '2020-01-01' })
        )
      ).code
    ).toBe('invalid_period')
  })

  it('removes a mistaken entry by link id and audits the deleted row', async () => {
    const { writes, matching, audit } = service([contacts(), lockLink(linkRow)])
    await writes.removeCompanyLink(request(), ada, link)
    expect(matching(/DELETE FROM public\.contact_company/)[0]!.parameters).toEqual([tenant, link])
    expect(matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        action: 'delete',
        revisions: [expect.objectContaining({ op: 'D', before: expect.objectContaining(linkRow) })],
      })
    )
    const missing = service([contacts()])
    expect((await rejection(missing.writes.removeCompanyLink(request(), ada, link))).code).toBe(
      'not_found'
    )
  })
})

describe('hat assignments', () => {
  const hatRow = {
    contact_id: ada,
    hat_id: hat,
    role_in_context: 'Buyer',
    is_primary: false,
    is_active: true,
    created_at: new Date('2026-01-01T00:00:00Z'),
  }
  const lockHat = (row: Record<string, unknown>): Handler => [
    /FROM public\.contact_hats\s+WHERE[\s\S]*FOR UPDATE/,
    () => ({ rows: [row] }),
  ]

  it('assigns a hat of the tenant and answers a duplicate with already_linked', async () => {
    const ok = service([
      contacts(),
      [/SELECT id, is_system FROM public\.hats/, () => ({ rows: [{ id: hat, is_system: false }] })],
      [/INSERT INTO public\.contact_hats/, () => ({ rows: [hatRow] })],
    ])
    await ok.writes.assignHat(request(), ada, { hat_id: hat, role_in_context: 'Buyer' })
    expect(ok.matching(/INSERT INTO public\.contact_hats/)[0]!.parameters).toEqual([
      ada,
      hat,
      'Buyer',
      tenant,
      false,
    ])
    const duplicate = service([
      contacts(),
      [/SELECT id, is_system FROM public\.hats/, () => ({ rows: [{ id: hat, is_system: false }] })],
      [/INSERT INTO public\.contact_hats/, unique],
    ])
    expect(
      (await rejection(duplicate.writes.assignHat(request(), ada, { hat_id: hat }))).code
    ).toBe('already_linked')
    const foreign = service([contacts()])
    expect((await rejection(foreign.writes.assignHat(request(), ada, { hat_id: hat }))).code).toBe(
      'not_found'
    )
  })

  it('never assigns the system hat by hand and leaves it out of the choices', async () => {
    const system = service([
      contacts(),
      [/SELECT id, is_system FROM public\.hats/, () => ({ rows: [{ id: hat, is_system: true }] })],
    ])
    const error = await rejection(system.writes.assignHat(request(), ada, { hat_id: hat }))
    expect(error.code).toBe('system_hat')
    expect(error.status).toBe(409)
    expect(system.matching(/INSERT INTO public\.contact_hats/)).toHaveLength(0)

    const options = service([[/SELECT id FROM public\.contact/, () => ({ rows: [{ id: ada }] })]])
    await options.writes.options(request(), ada, { kind: 'hat' })
    expect(options.matching(/FROM public\.hats h/)[0]!.sql).toMatch(/h\.is_system = false/)
  })

  it('keeps one primary hat per contact inside the transaction', async () => {
    const { writes, matching } = service([
      contacts(),
      lockHat(hatRow),
      [/UPDATE public\.contact_hats\s+SET role_in_context/, () => ({ rows: [hatRow] })],
    ])
    await writes.updateHatLink(request(), ada, hat, { is_primary: true })
    const clear = matching(/UPDATE public\.contact_hats SET is_primary = false/)[0]!
    expect(clear.parameters).toEqual([tenant, ada, hat, hat])
    expect(matching(/SET role_in_context/)[0]!.parameters.slice(0, 3)).toEqual([
      'Buyer',
      true,
      true,
    ])
  })

  it('deactivates without deleting, drops primary, and refuses an inactive primary', async () => {
    const deactivate = service([
      contacts(),
      lockHat({ ...hatRow, is_primary: true }),
      [/SET role_in_context/, () => ({ rows: [hatRow] })],
    ])
    await deactivate.writes.updateHatLink(request(), ada, hat, { is_active: false })
    expect(deactivate.matching(/SET role_in_context/)[0]!.parameters.slice(0, 3)).toEqual([
      'Buyer',
      false,
      false,
    ])
    expect(deactivate.matching(/DELETE/)).toHaveLength(0)

    const inactive = service([contacts(), lockHat({ ...hatRow, is_active: false })])
    expect(
      (await rejection(inactive.writes.updateHatLink(request(), ada, hat, { is_primary: true })))
        .code
    ).toBe('inactive_primary')

    const reactivate = service([
      contacts(),
      lockHat({ ...hatRow, is_active: false }),
      [/SET role_in_context/, () => ({ rows: [hatRow] })],
    ])
    await reactivate.writes.updateHatLink(request(), ada, hat, {
      is_active: true,
      role_in_context: null,
    })
    expect(reactivate.matching(/SET role_in_context/)[0]!.parameters.slice(0, 3)).toEqual([
      null,
      false,
      true,
    ])
  })

  it('removes only this contact’s assignment inside the tenant', async () => {
    const { writes, matching } = service([contacts(), lockHat(hatRow)])
    await writes.removeHat(request(), ada, hat)
    expect(matching(/DELETE FROM public\.contact_hats/)[0]!.parameters).toEqual([tenant, ada, hat])
  })
})

describe('legacy projects and assign options', () => {
  it('removes a legacy project link by project id within the tenant', async () => {
    const project = '00000000-0000-4000-8000-000000000099'
    const { writes, matching } = service([
      contacts(),
      [/FROM public\.contact_project/, () => ({ rows: [{ id: link, project_id: project }] })],
    ])
    await writes.removeProject(request(), ada, project)
    expect(matching(/FROM public\.contact_project/)[0]!.parameters).toEqual([tenant, ada, project])
    expect(matching(/DELETE FROM public\.contact_project/)[0]!.parameters).toEqual([tenant, link])
  })

  it('searches by name in Core with an exact match count and the existing link', async () => {
    const { writes, matching } = service([
      [/SELECT id FROM public\.contact\s/, () => ({ rows: [{ id: ada }] })],
      [
        /FROM public\.company c/,
        () => ({
          rows: [
            {
              id: company,
              name: 'Meidorn 100% Immobilien',
              detail: 'Real estate',
              relation_id: link,
              state: 'ended',
              total: '42',
            },
          ],
        }),
      ],
    ])
    const result = await writes.options(request('viewer'), ada, {
      kind: 'company',
      q: '100%_',
      limit: 5,
    })
    expect(result).toEqual({
      kind: 'company',
      items: [
        {
          id: company,
          name: 'Meidorn 100% Immobilien',
          detail: 'Real estate',
          link: { relation_id: link, state: 'ended' },
        },
      ],
      count: { value: 42, relation: 'exact' },
    })
    const search = matching(/FROM public\.company c/)[0]!
    expect(search.parameters).toEqual([ada, tenant, '%100\\%\\_%', '%100\\%\\_%', 5])
    const none = service([[/SELECT id FROM public\.contact\s/, () => ({ rows: [{ id: ada }] })]])
    expect(await none.writes.options(request(), ada, { kind: 'hat' })).toEqual({
      kind: 'hat',
      items: [],
      count: { value: 0, relation: 'exact' },
    })
  })
})
