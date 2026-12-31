import { SemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'

// Importing this composition root pulls in `config/env`, which calls `process.exit(1)` when
// DATABASE_URL is unset. Nothing here opens a connection -- every client is a double and the
// participant-thread tests drive a DummyDriver -- so a syntactically valid placeholder is enough,
// and `??=` leaves a real value (CI, a local .env) untouched.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:5432/unused'
})

import { aiWorkloadCompletionTimeoutMs } from '../../ai-runtime/workloads/catalog'
import type { Database } from '../../config/database'
import type { ObjectWikiSubject } from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import {
  createObjectWikiModelPort,
  KyselyObjectWikiParticipantThreadResolver,
  KyselyObjectWikiCachedSourceAdmission,
  KyselyObjectWikiSubjectResolver,
} from './ObjectWikiProjectionRuntime'

const { createCompletion, resolveWorkload, resolveProfile, providerFetchOptions } = vi.hoisted(() => ({
  createCompletion: vi.fn(),
  resolveWorkload: vi.fn(),
  resolveProfile: vi.fn(),
  providerFetchOptions: vi.fn(),
}))

vi.mock('openai', () => ({
  default: class OpenAITestClient {
    readonly chat = { completions: { create: createCompletion } }
  },
}))
vi.mock('../TenantProviderTransport', () => ({
  createProtectedProviderFetch: (options: unknown) => {
    providerFetchOptions(options)
    return vi.fn()
  },
}))
vi.mock('../../ai-runtime/profiles/RuntimeProfileResolver', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runtimeProfileResolver: { resolve: resolveProfile },
}))
vi.mock('../../ai-runtime/usage/ProviderAttemptAccounting', () => ({
  ProviderAttemptAccounting: class ProviderAttemptAccountingTestDouble {},
}))
vi.mock('../../ai-runtime/workloads', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PersistentAIWorkloadResolver: class PersistentAIWorkloadResolverTestDouble {
    resolve = resolveWorkload
  },
}))

/** The composition root never queries in these tests: the resolver and the client are doubles. */
const db = {} as unknown as Kysely<Database>

const TENANT = '00000000-0000-4000-8000-000000000001'
const CONTACT = '217d8c59-af35-4e42-945c-3f8fbfe2bb40'
const INITIATIVE = '317d8c59-af35-4e42-945c-3f8fbfe2bb40'
const THREAD_A = '60000000-0000-4000-8000-00000000000a'
const THREAD_B = '60000000-0000-4000-8000-00000000000b'
const INITIATIVE_REF = '50000000-0000-4000-8000-000000000002'

const contact: ObjectWikiSubject = {
  object_type: 'contact',
  object_id: CONTACT,
  object_ref_id: '50000000-0000-4000-8000-000000000001',
  display_name: 'Nora Sonntag',
}

/**
 * A Kysely over a driver that records every statement and answers from a queue -- the harness the
 * retrieval gateway tests use. The candidate ordering is raw SQL, so the statement that was issued
 * is the only place the assertion can live.
 */
function recordingDb(responses: Array<{ rows: unknown[] }> = []) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return queue.shift() ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by the participant thread read')
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

/** Collapse whitespace and case so the assertions read on intent, not on formatting. */
function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase()
}

function resolvedRuntime(provider: string, model: string) {
  return {
    execution: {
      provider_name: provider,
      model,
      apiKey: 'test-key',
      baseURL: 'https://provider.test/v1',
      credentialId: 'cred-1',
    },
  }
}

function storedProfile(choice: Record<string, unknown>) {
  return {
    profile: {
      thinking_enabled: false,
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_config: {},
      ...choice,
    },
  }
}

const initiativeObjectRef = (overrides: Record<string, unknown> = {}) => ({
  id: INITIATIVE_REF,
  object_type: 'initiative',
  object_id: INITIATIVE,
  source_hash: 'a'.repeat(64),
  source_version: 1,
  visibility_scope: 'tenant',
  no_ai_usage: false,
  deleted_at: null,
  updated_at: new Date('2026-09-01T00:00:00Z'),
  ...overrides,
})

describe('KyselyObjectWikiSubjectResolver initiative source policy', () => {
  const input = {
    tenantId: TENANT,
    userId: '10000000-0000-4000-8000-000000000002',
    objectType: 'initiative' as const,
    objectId: INITIATIVE,
  }

  it('resolves an initiative only after Atomic Context admits its object_ref', async () => {
    const recorded = recordingDb([
      { rows: [{ id: INITIATIVE_REF }] },
      { rows: [initiativeObjectRef()] },
      { rows: [{ name: 'Allowed initiative' }] },
    ])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db).resolve(input)

    expect(subject).toMatchObject({
      object_type: 'initiative',
      object_id: INITIATIVE,
      object_ref_id: INITIATIVE_REF,
      display_name: 'Allowed initiative',
    })
    expect(recorded.queries).toHaveLength(3)
    expect(recorded.queries[1]!.sql).toContain('"visibility_scope"')
    expect(recorded.queries[1]!.sql).toContain('"no_ai_usage"')
  })

  it.each([
    ['no-AI restricted', { no_ai_usage: true }],
    ['outside the current audience allowlist', { visibility_scope: 'private' }],
  ])('does not resolve an initiative that is %s', async (_name, policyFields) => {
    const recorded = recordingDb([
      { rows: [{ id: INITIATIVE_REF }] },
      { rows: [initiativeObjectRef(policyFields)] },
    ])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db).resolve(input)

    expect(subject).toBeNull()
    // The policy denial happens before the display-name lookup.
    expect(recorded.queries).toHaveLength(2)
  })

  it('fails closed when the authorized ref identity differs from the requested initiative', async () => {
    const recorded = recordingDb([
      { rows: [{ id: INITIATIVE_REF }] },
      { rows: [initiativeObjectRef({ object_id: CONTACT })] },
    ])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db).resolve(input)

    expect(subject).toBeNull()
    expect(recorded.queries).toHaveLength(2)
  })
})

describe('KyselyObjectWikiSubjectResolver private user wiki', () => {
  const actor = '10000000-0000-4000-8000-000000000002'
  const input = { tenantId: TENANT, userId: actor, objectType: 'user' as const, objectId: actor }
  const source = () => initiativeObjectRef({ object_type: 'user', object_id: actor, visibility_scope: 'scope' })

  it('does not even resolve another user object before any cache or source lookup', async () => {
    const recorded = recordingDb()
    expect(await new KyselyObjectWikiSubjectResolver(recorded.db).resolve({ ...input, objectId: CONTACT })).toBeNull()
    expect(recorded.queries).toHaveLength(0)
  })

  it('reads the existing own-user object through the fresh AU4 source-policy fence', async () => {
    const recorded = recordingDb([{ rows: [{ id: INITIATIVE_REF }] }, { rows: [source()] }])
    expect(await new KyselyObjectWikiSubjectResolver(recorded.db).resolve(input)).toEqual({
      object_type: 'user', object_id: actor, object_ref_id: INITIATIVE_REF, display_name: 'Du',
    })
    expect(recorded.queries).toHaveLength(2)
    expect(recorded.queries.every(query => query.parameters.includes(TENANT))).toBe(true)
  })

  it.each([{ no_ai_usage: true }, { deleted_at: new Date() }])('refuses an own-user source denied by current policy %j', async policy => {
    const recorded = recordingDb([{ rows: [{ id: INITIATIVE_REF }] }, { rows: [{ ...source(), ...policy }] }])
    expect(await new KyselyObjectWikiSubjectResolver(recorded.db).resolve(input)).toBeNull()
  })

  it('does not find an own-user reference in another tenant', async () => {
    const recorded = recordingDb([{ rows: [] }])
    expect(await new KyselyObjectWikiSubjectResolver(recorded.db).resolve({ ...input, tenantId: THREAD_A })).toBeNull()
    expect(recorded.queries[0]!.parameters).toContain(THREAD_A)
    expect(recorded.queries).toHaveLength(1)
  })
})

function completion(content: string, finishReason: string) {
  return { choices: [{ message: { content }, finish_reason: finishReason }] }
}

async function complete() {
  return createObjectWikiModelPort(db).complete({
    tenantId: '10000000-0000-4000-8000-000000000001',
    userId: '20000000-0000-4000-8000-000000000001',
    system: 'system',
    user: 'user',
    maxTokens: 64_000,
  })
}

beforeEach(() => {
  createCompletion.mockReset()
  resolveWorkload.mockReset()
  resolveProfile.mockReset()
  resolveProfile.mockResolvedValue(storedProfile({}))
  createCompletion.mockResolvedValue(completion('{"summary":{}}', 'stop'))
})

describe('createObjectWikiModelPort truncation', () => {
  beforeEach(() => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('qwen', 'qwen3.8-flash'))
  })

  it('reports a length-cut completion as truncated rather than as a page', async () => {
    createCompletion.mockResolvedValue(completion('{"summary":{"statement":"cut', 'length'))

    await expect(complete()).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'MODEL_OUTPUT_TRUNCATED',
      detail: 'completion stopped at the 64000-token output cap',
      provider: 'qwen',
      model: 'qwen3.8-flash',
    })
  })

  it('accepts a completion the model finished on its own', async () => {
    createCompletion.mockResolvedValue(completion('{"summary":{}}', 'stop'))

    await expect(complete()).resolves.toMatchObject({
      status: 'ok',
      content: '{"summary":{}}',
    })
    expect(resolveWorkload).toHaveBeenCalledWith({
      workload: 'semantic_memory.wiki_projection',
      legacyRuntimeKey: 'semantic_memory.wiki_projection',
      tenantId: '10000000-0000-4000-8000-000000000001',
      userId: '20000000-0000-4000-8000-000000000001',
      maxTokens: 64_000,
    })
    expect(createCompletion.mock.calls[0][0].model).toBe('qwen3.8-flash')
  })
})

describe('createObjectWikiModelPort thinking control', () => {
  it('follows the stored profile: thinking on at the provider default depth', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('tokenplan', 'deepseek-v4.1-flash-1214'))
    resolveProfile.mockResolvedValue(
      storedProfile({ thinking_enabled: true, reasoning_enabled: true })
    )

    await complete()

    expect(resolveProfile).toHaveBeenCalledWith({
      tenantId: '10000000-0000-4000-8000-000000000001',
      userId: '20000000-0000-4000-8000-000000000001',
      runtimeKey: 'semantic_memory.wiki_projection',
    })
    const request = createCompletion.mock.calls[0][0]
    expect(request).toMatchObject({
      model: 'deepseek-v4.1-flash-1214',
      max_tokens: 64_000,
      enable_thinking: true,
      response_format: { type: 'json_object' },
    })
    expect(request).not.toHaveProperty('reasoning_effort')
    expect(request).not.toHaveProperty('temperature')
  })

  it('sends a depth only when the stored profile names one', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('tokenplan', 'deepseek-v4.1-flash-1214'))
    resolveProfile.mockResolvedValue(
      storedProfile({ thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'low' })
    )

    await complete()

    expect(createCompletion.mock.calls[0][0]).toMatchObject({
      enable_thinking: true,
      reasoning_effort: 'low',
    })
  })

  it('keeps thinking off and temperature 0 when the stored profile has it off', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('tokenplan', 'qwen3.8-flash'))

    await complete()

    expect(createCompletion.mock.calls[0][0]).toMatchObject({
      enable_thinking: false,
      temperature: 0,
    })
  })

  it('gives the transport the same clock the provider dispatcher reads', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('tokenplan', 'deepseek-v4.1-flash-1214'))

    await complete()

    expect(providerFetchOptions.mock.lastCall![0]).toMatchObject({
      timeoutMs: aiWorkloadCompletionTimeoutMs({
        workload: 'semantic_memory.wiki_projection',
        runtimeKey: 'semantic_memory.wiki_projection',
        lane: 'object-wiki',
        defaultTimeoutMs: 120_000,
      }),
    })
    expect(providerFetchOptions.mock.lastCall![0].timeoutMs).toBe(600_000)
  })

  it('sends enable_thinking:false for a Qwen model, which thinks by default', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('qwen', 'qwen3.8-flash'))

    await complete()

    expect(createCompletion).toHaveBeenCalledTimes(1)
    expect(createCompletion.mock.calls[0][0]).toHaveProperty('enable_thinking', false)
  })

  it('sends the disabled thinking object for a DeepSeek model', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('deepseek', 'deepseek-v4-flash'))

    await complete()

    expect(createCompletion.mock.calls[0][0]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(createCompletion.mock.calls[0][0].response_format).toEqual({ type: 'json_object' })
    expect(createCompletion.mock.calls[0][0]).not.toHaveProperty('enable_thinking')
  })

  it('keeps Token Plan JSON output without sending an unsupported JSON wire control', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('tokenplan', 'deepseek-v4-flash-0731'))

    await expect(complete()).resolves.toMatchObject({ status: 'ok', content: '{"summary":{}}' })

    expect(createCompletion.mock.calls[0][0]).not.toHaveProperty('response_format')
    expect(createCompletion.mock.calls[0][0].model).toBe('deepseek-v4-flash-0731')
  })

  it('omits every thinking parameter for a model that declares no location', async () => {
    resolveWorkload.mockResolvedValue(resolvedRuntime('deepseek', 'deepseek-chat'))

    await complete()

    expect(createCompletion.mock.calls[0][0]).not.toHaveProperty('thinking')
    expect(createCompletion.mock.calls[0][0]).not.toHaveProperty('enable_thinking')
  })
})

describe('KyselyObjectWikiParticipantThreadResolver', () => {
  it('ranks candidate threads by when their knowledge was observed, not when it was written', async () => {
    // The defect this pins: `max(created_at) DESC` is row-insertion order, so the 2026-09-05
    // backfill of one subject's 107 OLDEST emails put her oldest thread at rank 1 and made the
    // whole ranking the backfill's processing order reversed. Measured on live data 2026-09-06,
    // swapping this one aggregate moves her 2026-07-29 thread from rank 70 of 106 to rank 3.
    // This row set is now unclipped and the read budget is 150, so for her 106 threads the order
    // no longer decides the page -- but it is still the only ranking key the budget has, so it
    // decides every page above 150.
    const { db: recording, queries } = recordingDb([{ rows: [] }])
    await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs({
      tenantId: TENANT,
      subject: contact,
    })
    const sql = normalize(queries[0]!.sql)
    expect(sql).toContain('order by ( select max(u.observed_at)')
    expect(sql).toContain(') desc nulls last, id')
    expect(sql).not.toContain('max(u.created_at)')
  })

  it('states NULLS LAST so an empty aggregate can never rank first', async () => {
    // `atomic_unit.observed_at` is NOT NULL and the EXISTS preselect guarantees at least one row,
    // so the maximum is unreachable-NULL today. Postgres nevertheless ranks NULL FIRST under DESC,
    // which is the same "oldest content at rank 1" failure being removed here -- so the fallback is
    // written down rather than inherited from the default.
    const { db: recording, queries } = recordingDb([{ rows: [] }])
    await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs({
      tenantId: TENANT,
      subject: contact,
    })
    expect(normalize(queries[0]!.sql)).toContain('desc nulls last')
  })

  it('returns the full candidate set unclipped, so the assembler can disclose what it skipped', async () => {
    // An internal task removed the `LIMIT BUDGET + 1` clip: a resolver that never returns more
    // than one past the budget can only ever report one omitted thread. Reordering must not
    // reintroduce a clip -- the read budget belongs to the assembler, which knows what it read.
    const { db: recording, queries } = recordingDb([{ rows: [] }])
    await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs({
      tenantId: TENANT,
      subject: contact,
    })
    expect(normalize(queries[0]!.sql)).not.toContain('limit')
  })

  it('returns the rows in the order the database ranked them', async () => {
    const { db: recording } = recordingDb([
      {
        rows: [
          { id: THREAD_A, has_units: true, resolved: true },
          { id: THREAD_B, has_units: true, resolved: true },
        ],
      },
    ])
    const result = await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs(
      {
        tenantId: TENANT,
        subject: contact,
      }
    )
    expect(result.refs).toEqual([THREAD_A, THREAD_B])
  })

  /**
   * The filter this fix removes. The `EXISTS` preselect was a WHERE clause, so
   * a thread carrying no atomic unit left the row set here — one query BEFORE anything counted
   * omissions — and the page could then only be honest about the survivors. Measured 2026-09-08 in
   * the owner tenant: 194 participating threads, 163 with an `object_ref`, ONE of those
   * unit-bearing, and the page reported `coverage.complete: true`.
   *
   * The classification has to be a projected column, not a predicate: a predicate that removes a
   * row cannot be counted downstream by anything, which is the whole mechanism of the defect.
   */
  it('classifies threads without units instead of filtering them out of the row set', async () => {
    const { db: recording, queries } = recordingDb([
      {
        rows: [
          { id: THREAD_A, has_units: true, resolved: true },
          { id: THREAD_B, has_units: false, resolved: true },
        ],
      },
    ])
    const result = await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs(
      { tenantId: TENANT, subject: contact }
    )

    expect(result.refs).toEqual([THREAD_A])
    expect(result.excluded).toEqual([
      { reason: 'participant_thread_without_units', ids: [THREAD_B] },
    ])
    // The unit test above pins the shape; this pins the mechanism. A WHERE that drops the row
    // makes the classification unreachable no matter what the caller does with it.
    const sql = normalize(queries[0]!.sql)
    expect(sql).toContain('as has_units')
    expect(sql).not.toMatch(/where[\s\S]*exists \(\s*select 1 from public\.atomic_unit/u)
  })

  it('keeps a thread the object layer has no reference for, as its own exclusion class', async () => {
    const { db: recording } = recordingDb([
      { rows: [{ id: THREAD_B, has_units: false, resolved: false }] },
    ])
    const result = await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs(
      { tenantId: TENANT, subject: contact }
    )

    expect(result.refs).toEqual([])
    expect(result.excluded).toEqual([{ reason: 'participant_thread_unresolved', ids: [THREAD_B] }])
  })

  it('issues no participant read for a subject with no participation model', async () => {
    const { db: recording, queries } = recordingDb()
    const result = await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs(
      {
        tenantId: TENANT,
        subject: { ...contact, object_type: 'initiative' },
      }
    )
    expect(result.refs).toEqual([])
    expect(result.excluded).toEqual([])
    expect(queries).toHaveLength(0)
  })
})

describe('company page subject and thread fan-in (plan item AU6.company-wiki)', () => {
  const COMPANY = '417d8c59-af35-4e42-945c-3f8fbfe2bb40'
  const COMPANY_REF = '50000000-0000-4000-8000-000000000003'
  const company: ObjectWikiSubject = {
    object_type: 'company',
    object_id: COMPANY,
    object_ref_id: COMPANY_REF,
    display_name: 'Muster GmbH',
  }
  const input = {
    tenantId: TENANT,
    userId: '10000000-0000-4000-8000-000000000002',
    objectType: 'company' as const,
    objectId: COMPANY,
  }
  const companyObjectRef = (overrides: Record<string, unknown> = {}) =>
    initiativeObjectRef({
      id: COMPANY_REF,
      object_type: 'company',
      object_id: COMPANY,
      ...overrides,
    })

  it('reuses the contact fan-in with a membership predicate instead of a second query', async () => {
    const forCompany = recordingDb([{ rows: [{ id: THREAD_A, has_units: true, resolved: true }] }])
    const result = await new KyselyObjectWikiParticipantThreadResolver(
      forCompany.db
    ).resolveThreadRefs({ tenantId: TENANT, subject: company })
    const forContact = recordingDb([{ rows: [] }])
    await new KyselyObjectWikiParticipantThreadResolver(forContact.db).resolveThreadRefs({
      tenantId: TENANT,
      subject: contact,
    })

    expect(result.refs).toEqual([THREAD_A])
    expect(forCompany.queries).toHaveLength(1)
    const companySql = normalize(forCompany.queries[0]!.sql)
    const contactSql = normalize(forContact.queries[0]!.sql)
    // Same statement on both sides of the one predicate: classification, tenant fence on the
    // thread, and the newest-knowledge order are shared, not restated.
    const [companyHead, companyTail] = companySql.split('where tp.contact_id in (')
    const [contactHead] = contactSql.split('where tp.contact_id = ')
    expect(companyHead).toBe(contactHead)
    expect(companyTail).toBeDefined()
    expect(companySql).toContain('order by ( select max(u.observed_at)')
    expect(contactSql).not.toContain('contact_company')
  })

  it('fences every member the way a contact page fences its own subject', async () => {
    const { db: recording, queries } = recordingDb([{ rows: [] }])
    await new KyselyObjectWikiParticipantThreadResolver(recording).resolveThreadRefs({
      tenantId: TENANT,
      subject: company,
    })
    const sql = normalize(queries[0]!.sql)
    expect(sql).toContain('from public.contact_company as member')
    expect(sql).toContain('member.is_current = true')
    // Tenant scope on the membership row and on the contact row, in addition to RLS.
    expect(sql).toContain('member_contact.tenant_id = member.tenant_id')
    // A contact in the Trash, or one whose connector source is not AI-visible, has no page of
    // its own and therefore contributes no thread to the company's page.
    expect(sql).toContain('member_contact.deleted_at is null')
    expect(sql).toContain('contact_source_link')
    expect(queries[0]!.parameters).toContain(COMPANY)
    expect(queries[0]!.parameters).toContain(TENANT)
  })

  it('gives a company no addresses of its own: a company is not a person', async () => {
    const { db: recording, queries } = recordingDb()
    const addresses = await new KyselyObjectWikiParticipantThreadResolver(
      recording
    ).resolveSubjectAddresses({ tenantId: TENANT, subject: company })
    expect(addresses).toEqual([])
    expect(queries).toHaveLength(0)
  })

  it('resolves a live, registered company through the object_ref source-policy fence', async () => {
    const registrar = vi.fn()
    const recorded = recordingDb([
      { rows: [{ id: COMPANY }] },
      { rows: [{ id: COMPANY_REF }] },
      { rows: [companyObjectRef()] },
      { rows: [{ name: 'Muster GmbH' }] },
    ])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db, registrar).resolve(input)

    expect(subject).toEqual(company)
    expect(registrar).not.toHaveBeenCalled()
    expect(recorded.queries).toHaveLength(4)
    expect(normalize(recorded.queries[0]!.sql)).toContain('from public.company')
    expect(normalize(recorded.queries[0]!.sql)).toContain('deleted_at is null')
    expect(recorded.queries[2]!.sql).toContain('"no_ai_usage"')
    expect(normalize(recorded.queries[3]!.sql)).toContain('select name from public.company')
  })

  it('has no page for a company in the Trash or of another tenant, and registers nothing', async () => {
    const registrar = vi.fn()
    const recorded = recordingDb([{ rows: [] }])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db, registrar).resolve(input)

    expect(subject).toBeNull()
    expect(registrar).not.toHaveBeenCalled()
    expect(recorded.queries).toHaveLength(1)
  })

  it('registers the object_ref of a live company on first read, once (finding F12)', async () => {
    const registrar = vi.fn(async () => undefined)
    const recorded = recordingDb([
      { rows: [{ id: COMPANY }] },
      { rows: [] },
      { rows: [{ id: COMPANY_REF }] },
      { rows: [companyObjectRef()] },
      { rows: [{ name: 'Muster GmbH' }] },
    ])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db, registrar).resolve(input)

    expect(subject).toEqual(company)
    expect(registrar).toHaveBeenCalledTimes(1)
    expect(registrar).toHaveBeenCalledWith({ tenantId: TENANT, companyId: COMPANY })
  })

  it('answers "no readable subject" when the registration did not produce a ref', async () => {
    const registrar = vi.fn(async () => undefined)
    const recorded = recordingDb([{ rows: [{ id: COMPANY }] }, { rows: [] }, { rows: [] }])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db, registrar).resolve(input)

    expect(subject).toBeNull()
    expect(registrar).toHaveBeenCalledTimes(1)
    expect(recorded.queries).toHaveLength(3)
  })

  it.each([
    ['no-AI restricted', { no_ai_usage: true }],
    ['outside the current audience allowlist', { visibility_scope: 'private' }],
  ])('does not resolve a company that is %s', async (_name, policyFields) => {
    const recorded = recordingDb([
      { rows: [{ id: COMPANY }] },
      { rows: [{ id: COMPANY_REF }] },
      { rows: [companyObjectRef(policyFields)] },
    ])
    const subject = await new KyselyObjectWikiSubjectResolver(recorded.db).resolve(input)

    expect(subject).toBeNull()
    expect(recorded.queries).toHaveLength(3)
  })

  it('never registers for a contact or an initiative without a ref', async () => {
    const registrar = vi.fn()
    for (const objectType of ['contact', 'initiative'] as const) {
      const recorded = recordingDb([{ rows: [] }])
      const subject = await new KyselyObjectWikiSubjectResolver(recorded.db, registrar).resolve({
        ...input,
        objectType,
      })
      expect(subject).toBeNull()
      expect(recorded.queries).toHaveLength(1)
    }
    expect(registrar).not.toHaveBeenCalled()
  })
})

describe('cached wiki source admission', () => {
  it('applies the canonical source policy to every distinct persisted source and evidence on each read', async () => {
    let enabled = true
    const reads: string[] = []
    const admission = new SemanticSourceAdmissionService({
      readObject: async ({ objectRefId }) => {
        reads.push(objectRefId)
        return {
          objectRefId,
          objectType: objectRefId === contact.object_ref_id ? 'contact' : 'chat_message',
          objectId: CONTACT,
          sourceHash: 'a'.repeat(64),
          sourceVersion: '1',
          visibilityScope: 'tenant',
          noAiUsage: false,
          deleted: false,
        }
      },
      readChatSource: async () => ({
        role: 'user',
        aiContextEnabled: enabled,
        occurredAt: new Date('2026-09-01T00:00:00Z'),
      }),
      readEmailSource: async () => undefined,
      readCurrentRules: async () => [],
    })
    const rows = [{ source_ref_id: THREAD_A, source_version: '1', source_hash: 'a'.repeat(64) }]
    const recorded = recordingDb([{ rows }, { rows }])
    const gate = new KyselyObjectWikiCachedSourceAdmission(
      recorded.db as Kysely<Database>,
      admission
    )
    const request = {
      tenantId: TENANT,
      userId: CONTACT,
      objectRefId: contact.object_ref_id,
      projectionId: THREAD_B,
    }
    expect(await gate.isAdmitted(request)).toBe(true)
    enabled = false
    expect(await gate.isAdmitted(request)).toBe(false)
    expect(reads).toEqual([contact.object_ref_id, THREAD_A, contact.object_ref_id, THREAD_A])
    expect(recorded.queries[0]!.sql).toContain('atomic_unit_derivation_source')
    expect(recorded.queries[0]!.sql).toContain('atomic_unit_evidence')
    expect(recorded.queries[0]!.parameters).toEqual([TENANT, THREAD_B, TENANT, THREAD_B])
  })
})

it('reads one current rule snapshot per cached read while rechecking every distinct source', async () => {
  const sourceIds = Array.from(
    { length: 100 },
    (_, i) => `60000000-0000-4000-8000-${String(i).padStart(12, '0')}`
  )
  const object = (id: string, type: string) => ({
    id,
    object_type: type,
    object_id: CONTACT,
    source_version: '1',
    source_hash: 'a'.repeat(64),
    visibility_scope: 'tenant',
    deleted_at: null,
    no_ai_usage: false,
  })
  const lineage = sourceIds.flatMap((id) => [
    { source_ref_id: id, source_version: '1', source_hash: 'a'.repeat(64) },
    { source_ref_id: id, source_version: '1', source_hash: 'a'.repeat(64) },
  ])
  const responses = (enabled: boolean) => [
    { rows: [object(contact.object_ref_id, 'contact')] },
    { rows: lineage },
    ...sourceIds.flatMap((id, index) => [
      { rows: [object(id, 'chat_message')] },
      ...(index === 0 ? [{ rows: [] }] : []),
      { rows: [{ role: 'user', ai_context_enabled: enabled, created_at: new Date() }] },
    ]),
  ]
  const recorded = recordingDb([...responses(true), ...responses(false)])
  const gate = new KyselyObjectWikiCachedSourceAdmission(recorded.db)
  const input = {
    tenantId: TENANT,
    userId: CONTACT,
    objectRefId: contact.object_ref_id,
    projectionId: THREAD_B,
  }
  expect(await gate.isAdmitted(input)).toBe(true)
  // Measured metadata SQL count, not a latency or live qualification claim. No unit payload read.
  expect(recorded.queries).toHaveLength(203)
  expect(
    recorded.queries.filter((query) => query.sql.includes('"semantic_source_admission_rule"'))
  ).toHaveLength(1)
  expect(recorded.queries.filter((query) => query.sql.includes('"chat_messages"'))).toHaveLength(
    100
  )
  expect(await gate.isAdmitted(input)).toBe(false)
  expect(recorded.queries).toHaveLength(208)
  expect(
    recorded.queries.filter((query) => query.sql.includes('"semantic_source_admission_rule"'))
  ).toHaveLength(2)
})
