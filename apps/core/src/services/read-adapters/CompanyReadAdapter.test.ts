import { describe, expect, it } from 'vitest'

import type {
  CompanyDetailInput,
  CompanyDetailResult,
  CompanyListInput,
  CompanyListResult,
  CompanyReadStageTimings,
} from '../retrieval/CompanyReadGatewayService'
import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import {
  CompanyReadAdapter,
  selectCompanyReadShape,
  type CompanyCanonicalReadGateway,
  type CompanyWorkspaceReadInput,
} from './CompanyReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const VERBAND = '55555555-5555-4555-8555-555555555555'

const TIMINGS: CompanyReadStageTimings = {
  pool_wait_ms: 1,
  book_scan_ms: 3,
  linkage_ms: 2,
}

function companyPreview(index: number) {
  return {
    ref: `company:0000000${index}-1111-4111-8111-111111111111`,
    name: `Firma Nummer ${index}`,
    industry: 'Verband',
    website: 'https://example.test',
    size: 'small',
    linked_contact_count: index,
  }
}

function listResult(input: {
  companies?: ReturnType<typeof companyPreview>[]
  hasMore?: boolean
  exhausted?: boolean
}): CompanyListResult {
  const companies = input.companies ?? [companyPreview(1)]
  const exhausted = input.exhausted ?? true
  return {
    schema: 'sara.read-gateway.company.list.v1',
    executed_shape: 'company.list',
    status: 'success',
    retrieval: { scan_ceiling: 50 },
    companies,
    coverage: {
      returned_count: companies.length,
      requested_count: 10,
      has_more: input.hasMore ?? false,
      predicate_exhausted: exhausted,
      negative_claims_allowed: exhausted,
      examined_count: 7,
    },
    limitations: [],
    stage_timings: TIMINGS,
  }
}

function detailResult(found: boolean): CompanyDetailResult {
  return found
    ? {
        schema: 'sara.read-gateway.company.detail.v1',
        executed_shape: 'company.detail',
        status: 'success',
        retrieval: { company_ref: `company:${VERBAND}` },
        companies: [
          {
            ...companyPreview(1),
            ref: `company:${VERBAND}`,
            linked_contact_count: 2,
            linked_people: [
              {
                ref: 'person:22222222-2222-4222-8222-222222222222',
                display_name: 'Erika Muster',
                role: 'Geschaeftsfuehrerin',
                department: null,
                is_primary: true,
                linked_at: '2026-02-01T00:00:00.000Z',
              },
            ],
            contacts: [{ label: 'office', email: 'contact8bf24fdb@example.invalid' }],
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-08-01T00:00:00.000Z',
          },
        ],
        coverage: {
          returned_count: 1,
          requested_count: 1,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 1,
        },
        limitations: [],
        stage_timings: TIMINGS,
      }
    : {
        schema: 'sara.read-gateway.company.detail.v1',
        executed_shape: 'company.detail',
        status: 'not_found',
        retrieval: { company_ref: `company:${VERBAND}` },
        companies: [],
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 0,
        },
        limitations: [`No company company:${VERBAND} exists in this workspace.`],
        stage_timings: TIMINGS,
      }
}

/**
 * A stub gateway whose overrides may answer synchronously.
 *
 * Spelled out rather than reusing `Partial<CompanyCanonicalReadGateway>`: the port returns
 * promises, every override here returns a plain fixture, and `Partial<…>` would demand a promise
 * from each of them. The awaiting is done below, so the type says so.
 */
function gateway(
  overrides: {
    list?: (input: CompanyListInput) => CompanyListResult | Promise<CompanyListResult>
    detail?: (input: CompanyDetailInput) => CompanyDetailResult | Promise<CompanyDetailResult>
    onList?: (input: CompanyListInput) => void
    onDetail?: (input: CompanyDetailInput) => void
  } = {}
): CompanyCanonicalReadGateway {
  return {
    list: async (input) => {
      overrides.onList?.(input)
      return overrides.list ? overrides.list(input) : listResult({})
    },
    detail: async (input) => {
      overrides.onDetail?.(input)
      return overrides.detail ? overrides.detail(input) : detailResult(true)
    },
  }
}

function request(overrides: Partial<CompanyWorkspaceReadInput> = {}): CompanyWorkspaceReadInput {
  return {
    domain: 'company',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'list',
    count: 10,
    ...overrides,
  }
}

describe('selectCompanyReadShape', () => {
  it('maps each read mode to its own shape', () => {
    expect(selectCompanyReadShape({ answerContract: 'list', readMode: 'list' })).toBe(
      'company.list'
    )
    expect(selectCompanyReadShape({ answerContract: 'fact', readMode: 'detail' })).toBe(
      'company.detail'
    )
  })

  it('splits the two refusals by their reason rather than collapsing them', () => {
    expect(selectCompanyReadShape({ answerContract: 'relationship', readMode: 'list' })).toBe(
      'company.relationship_unavailable'
    )
    for (const contract of ['explain', 'research'] as AnswerContract[]) {
      expect(selectCompanyReadShape({ answerContract: contract, readMode: 'list' })).toBe(
        'company.interpretive_unavailable'
      )
    }
  })

  it('leaves every other contract on a real shape', () => {
    const served = ANSWER_CONTRACTS.filter(
      (contract) => !['relationship', 'explain', 'research'].includes(contract)
    )
    for (const contract of served) {
      expect(selectCompanyReadShape({ answerContract: contract, readMode: 'list' })).toBe(
        'company.list'
      )
    }
  })
})

describe('CompanyReadAdapter request validation', () => {
  it('refuses a record_ref on the list instead of ignoring it', async () => {
    const adapter = new CompanyReadAdapter(gateway())
    await expect(adapter.read(request({ recordRef: `company:${VERBAND}` }))).rejects.toThrow(
      ReadAdapterRequestError
    )
  })

  it('refuses a detail read without a record_ref', async () => {
    const adapter = new CompanyReadAdapter(gateway())
    await expect(adapter.read(request({ readMode: 'detail' }))).rejects.toThrow(
      /requires record_ref/
    )
  })

  it('refuses a record_ref that is not a company reference', async () => {
    const adapter = new CompanyReadAdapter(gateway())
    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: 'person:not-a-uuid' }))
    ).rejects.toThrow(/record_ref must be company/)
  })
})

describe('CompanyReadAdapter envelope', () => {
  it('answers the list authoritatively when the book was read whole', async () => {
    const adapter = new CompanyReadAdapter(gateway())

    const result = await adapter.read(request({}))

    expect(result.meta.answerability.executed_shape).toBe('company.list')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.meta.source_refs).toEqual([companyPreview(1).ref])
    expect(result.meta.stage_timings).toEqual(TIMINGS)
  })

  it('carries the current people on the detail record', async () => {
    const adapter = new CompanyReadAdapter(gateway())

    const result = await adapter.read(
      request({ readMode: 'detail', answerContract: 'fact', recordRef: `company:${VERBAND}` })
    )

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.records[0]?.linked_people).toHaveLength(1)
    // The blob never leaves the database; only normalized pairs do.
    expect(result.records[0]?.contacts).toEqual([
      { label: 'office', email: 'contact8bf24fdb@example.invalid' },
    ])
  })

  it('turns a reference that resolves to nothing into a named refusal', async () => {
    const adapter = new CompanyReadAdapter(gateway({ detail: () => detailResult(false) }))

    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: `company:${VERBAND}` }))
    ).rejects.toMatchObject({ name: 'ReadAdapterRequestError', code: 'not_found' })
  })

  it('runs nothing for a contract no reviewed shape serves, and says so first', async () => {
    let ran = false
    const adapter = new CompanyReadAdapter(
      gateway({ onList: () => (ran = true), onDetail: () => (ran = true) })
    )

    const result = await adapter.read(request({ answerContract: 'relationship' }))

    expect(ran).toBe(false)
    expect(result.records).toEqual([])
    expect(result.meta.answerability.reason_code).toBe('no_shape_serves_contract')
    expect(result.meta.limitations[0]).toContain('ran no query at all')
    expect(result.meta.stage_timings).toBeUndefined()
  })

  it('refuses to state a number when the contract asked for one', async () => {
    const adapter = new CompanyReadAdapter(gateway())

    const result = await adapter.read(request({ answerContract: 'aggregate' }))

    expect(result.meta.answerability.reason_code).toBe('aggregate_without_count_shape')
  })
})


describe('literal company-name filter forwarding', () => {
  it.each([{ name: 'LINZ AG' }, { query: 'Linz' }, { name: 'Linz', query: 'Linz' }])('forwards one explicit filter %j with actor and continuation', async selector => {
    let received: CompanyListInput | undefined
    const adapter = new CompanyReadAdapter(gateway({ onList: input => { received = input } }))
    await adapter.read({ domain: 'company', tenantId: TENANT, userId: USER,
      answerContract: 'list', readMode: 'list', ...selector })
    expect(received).toMatchObject({ tenantId: TENANT, userId: USER, name: selector.name ?? selector.query })
  })
  it.each([
    { readMode: 'list' as const, name: 'A', query: 'B' },
    { readMode: 'detail' as const, name: 'A', recordRef: `company:${VERBAND}` },
  ])('does not execute conflicting or detail filters %j', async selector => {
    let ran = false
    const adapter = new CompanyReadAdapter(gateway({ onList: () => { ran = true }, onDetail: () => { ran = true } }))
    await expect(adapter.read({ domain: 'company', tenantId: TENANT, userId: USER,
      answerContract: 'fact', ...selector })).rejects.toBeInstanceOf(ReadAdapterRequestError)
    expect(ran).toBe(false)
  })
})
