import { describe, expect, it } from 'vitest'

import type {
  ContactByEmailInput,
  ContactByEmailResult,
  ContactDetailInput,
  ContactDetailResult,
  ContactIdentityResolution,
  ContactListInput,
  ContactListResult,
  ContactReadStageTimings,
  ExternalContactSourceInput,
  ExternalContactSourceResult,
} from '../retrieval/ContactReadGatewayService'
import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import {
  ContactReadAdapter,
  selectContactReadShape,
  type ContactCanonicalReadGateway,
  type ContactWorkspaceReadInput,
} from './ContactReadAdapter'
import { ReadAdapterRequestError, sealReadCursor, readCursorBinding } from './ReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const ERIKA = '22222222-2222-4222-8222-222222222222'

const TIMINGS: ContactReadStageTimings = {
  pool_wait_ms: 1,
  book_scan_ms: 4,
  match_ms: 0,
  enrichment_ms: 0,
}

function contactPreview(index: number) {
  return {
    ref: `person:0000000${index}-1111-4111-8111-111111111111`,
    record_version: 3,
    display_name: `Person Nummer ${index}`,
    primary_email: `person.nummer${index}@example.invalid`,
    emails: [`person.nummer${index}@example.invalid`],
    company: 'Muster & Partner',
  }
}

function listResult(input: {
  contacts?: ReturnType<typeof contactPreview>[]
  matched?: number
  hasMore?: boolean
  exhausted?: boolean
  nameTokens?: string[]
}): ContactListResult {
  const contacts = input.contacts ?? [contactPreview(1)]
  const matched = input.matched ?? contacts.length
  const exhausted = input.exhausted ?? true
  return {
    schema: 'sara.read-gateway.contact.list.v1',
    executed_shape: 'contact.list',
    status: 'success',
    retrieval: { name_tokens: input.nameTokens ?? [], scan_ceiling: 500 },
    contacts,
    matched_person_count: matched,
    matched_alternatives: Array.from({ length: Math.min(matched, 10) }, (_, index) => ({
      person_ref: contactPreview(index + 1).ref,
      display_name: contactPreview(index + 1).display_name,
    })),
    coverage: {
      returned_count: contacts.length,
      requested_count: 10,
      has_more: input.hasMore ?? false,
      predicate_exhausted: exhausted,
      negative_claims_allowed: exhausted,
      examined_count: 131,
    },
    limitations: [],
    stage_timings: TIMINGS,
  }
}

function byEmailResult(input: { matched: number; exhausted?: boolean }): ContactByEmailResult {
  const exhausted = input.exhausted ?? true
  const contacts = Array.from({ length: input.matched }, (_, index) => ({
    ...contactPreview(index + 1),
    matched_email: 'contactb81101e4@example.invalid',
  }))
  return {
    schema: 'sara.read-gateway.contact.by-email.v1',
    executed_shape: 'contact.by_email',
    status: 'success',
    retrieval: { address: 'contactb81101e4@example.invalid', scan_ceiling: 500 },
    contacts,
    resolution: {
      input_kind: 'email',
      method: 'verbatim_email',
      outcome: 'unambiguous',
      matched_person_count: input.matched,
      address_count: 1,
      alternatives_count: 0,
      alternatives: [],
      name_tokens: [],
    },
    coverage: {
      returned_count: contacts.length,
      requested_count: 10,
      has_more: false,
      predicate_exhausted: exhausted,
      negative_claims_allowed: exhausted,
      examined_count: 131,
    },
    limitations: [],
    stage_timings: TIMINGS,
  }
}

function detailResult(found: boolean): ContactDetailResult {
  return found
    ? {
        schema: 'sara.read-gateway.contact.detail.v1',
        executed_shape: 'contact.detail',
        status: 'success',
        retrieval: { person_ref: `person:${ERIKA}` },
        contacts: [
          {
            ref: `person:${ERIKA}`,
            record_version: 7,
            display_name: 'Erika Muster',
            first_name: 'Erika',
            last_name: 'Muster',
            nickname: null,
            formality: 'Sie',
            emails: ['contactb81101e4@example.invalid'],
            phone: null,
            photo: { present: false, source: null, set_at: null },
            companies: [],
            created_at: '2026-01-02T10:00:00.000Z',
            updated_at: '2026-08-01T10:00:00.000Z',
          },
        ],
        resolution: {
          input_kind: 'record_ref',
          method: 'record_ref',
          outcome: 'unambiguous',
          matched_person_count: 1,
          address_count: 1,
          alternatives_count: 0,
          alternatives: [],
          name_tokens: [],
        },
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
        schema: 'sara.read-gateway.contact.detail.v1',
        executed_shape: 'contact.detail',
        status: 'not_found',
        retrieval: { person_ref: `person:${ERIKA}` },
        contacts: [],
        resolution: {
          input_kind: 'record_ref',
          method: 'record_ref',
          outcome: 'unresolved',
          matched_person_count: 0,
          address_count: 0,
          alternatives_count: 0,
          alternatives: [],
          name_tokens: [],
        },
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 0,
        },
        limitations: [`No contact person:${ERIKA} exists in this workspace.`],
        stage_timings: TIMINGS,
      }
}

function gateway(
  overrides: Partial<ContactCanonicalReadGateway> = {}
): ContactCanonicalReadGateway {
  const calls: Array<{ method: string; input: unknown }> = []
  const base: ContactCanonicalReadGateway = {
    async list(input: ContactListInput) {
      calls.push({ method: 'list', input })
      return listResult({})
    },
    async byEmail(input: ContactByEmailInput) {
      calls.push({ method: 'byEmail', input })
      return byEmailResult({ matched: 1 })
    },
    async externalSources(input: ExternalContactSourceInput): Promise<ExternalContactSourceResult> {
      calls.push({ method: 'externalSources', input })
      return { executed_shape:input.email?'contact.external.by_email':'contact.external.list',records:[],
        coverage:{returned_count:0,requested_count:input.count??10,has_more:false,predicate_exhausted:true,
          negative_claims_allowed:input.crmNegativeClaimsAllowed===true,examined_count:0},
        continuation:{supported:true,token:null},limitations:[],stage_timings:TIMINGS }
    },
    async detail(input: ContactDetailInput) {
      calls.push({ method: 'detail', input })
      return detailResult(true)
    },
  }
  return Object.assign(base, overrides)
}

function request(overrides: Partial<ContactWorkspaceReadInput> = {}): ContactWorkspaceReadInput {
  return {
    domain: 'contact',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'list',
    count: 10,
    ...overrides,
  }
}

/**
 * Contract coverage, asserted exhaustively over the enum rather than over a hand-written list.
 *
 * Adding an eighth answer contract without deciding its contact shape has to fail here, not reach a
 * user as a silent refusal.
 */
const EXPECTED_SHAPE: Record<AnswerContract, string> = {
  fact: 'contact.list',
  list: 'contact.list',
  verify: 'contact.list',
  // Measured substrate gap: 97 edges over 60,617 objects. A relationship answer off the person book
  // would be structural silence wearing an authoritative shape.
  relationship: 'contact.relationship_unavailable',
  explain: 'contact.interpretive_unavailable',
  research: 'contact.interpretive_unavailable',
  aggregate: 'contact.aggregate_unavailable',
}

describe('contact facade contract coverage', () => {
  it('decides a shape for every declared answer contract', () => {
    expect(Object.keys(EXPECTED_SHAPE).sort()).toEqual([...ANSWER_CONTRACTS].sort())
  })

  for (const contract of ANSWER_CONTRACTS) {
    it(`serves ${contract} through ${EXPECTED_SHAPE[contract]}`, () => {
      expect(selectContactReadShape({ answerContract: contract, readMode: 'list' })).toBe(
        EXPECTED_SHAPE[contract]
      )
    })
  }

  it('keeps the read mode as the shape selector for the contracts it can serve', () => {
    expect(selectContactReadShape({ answerContract: 'fact', readMode: 'detail' })).toBe(
      'contact.detail'
    )
    expect(selectContactReadShape({ answerContract: 'fact', readMode: 'by_email' })).toBe(
      'contact.by_email'
    )
  })
})

describe('ContactReadAdapter request validation', () => {
  it('names the missing field rather than defaulting it', async () => {
    const adapter = new ContactReadAdapter(gateway())
    await expect(adapter.read(request({ readMode: 'detail' }))).rejects.toThrow(/record_ref/)
    await expect(adapter.read(request({ readMode: 'by_email' }))).rejects.toThrow(/requires email/)
  })

  it('rejects a filter this read mode would silently ignore', async () => {
    // v0 forwarded an untyped filter bag verbatim, so an invented key produced a successful call
    // that ignored it. A field the shape does not apply is a hard failure here for the same reason.
    const adapter = new ContactReadAdapter(gateway())
    await expect(
      adapter.read(request({ readMode: 'list', email: 'erika@example.com' }))
    ).rejects.toThrow(/read_mode=by_email/)
    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: `person:${ERIKA}`, name: 'Erika' }))
    ).rejects.toThrow(/record_ref alone/)
    await expect(
      adapter.read(request({ readMode: 'by_email', email: 'contactd5817ac7@example.invalid', name: 'Erika' }))
    ).rejects.toThrow(/not applied/)
  })

  it('refuses a record_ref that would resolve to nothing', async () => {
    const adapter = new ContactReadAdapter(gateway())
    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: 'person:nope' }))
    ).rejects.toThrow(/record_ref/)
  })
})

describe('ContactReadAdapter answerability', () => {
  it('reports a complete book scan as authoritative for a list', async () => {
    const adapter = new ContactReadAdapter(gateway())
    const result = await adapter.read(request({ answerContract: 'list' }))

    expect(result.meta.answerability.executed_shape).toBe('contact.list')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.directive).toBeNull()
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.records[0]).toMatchObject({ record_version: 3 })
  })

  it('reports a truncated window as partial rather than complete', async () => {
    const adapter = new ContactReadAdapter(
      gateway({
        async list() {
          return listResult({ matched: 40, hasMore: true })
        },
      })
    )
    const result = await adapter.read(request({ answerContract: 'list' }))

    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.coverage.has_more).toBe(true)
  })

  it('states "no contact named X" as an authoritative negative, not a failed resolution', async () => {
    // Doc 10 §4: at this book size the scan IS the population, so an empty name-filtered scan is an
    // answer. Dressing it as an unresolved identity would turn an answer into a refusal.
    const adapter = new ContactReadAdapter(
      gateway({
        async list() {
          return listResult({ contacts: [], matched: 0, nameTokens: ['gibtsnicht'] })
        },
      })
    )
    const result = await adapter.read(request({ answerContract: 'fact', name: 'Gibtsnicht' }))

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.reason_code).toBe('authoritative_negative')
    expect(result.meta.answerability.resolution).toBeNull()
  })

  it('refuses a fact read whose name matched several people, and offers them', async () => {
    // The one place doc 08 §2.4 bites on this domain: one specific value cannot be read off three
    // people, and answering from the first of them is the confident wrong answer this facade kills.
    const adapter = new ContactReadAdapter(
      gateway({
        async list() {
          return listResult({
            contacts: [contactPreview(1), contactPreview(2), contactPreview(3)],
            matched: 3,
            nameTokens: ['mueller'],
          })
        },
      })
    )
    const result = await adapter.read(request({ answerContract: 'fact', name: 'Müller' }))

    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.answerability.reason_code).toBe('resolution_ambiguous')
    expect(result.meta.answerability.resolution?.alternatives_count).toBe(3)
    // The envelope's `ReadAdapterResolution` declares only what every domain must state, so the
    // alternatives ride through structurally and are read back through the domain's own type. That
    // is the same shape the email domain uses; widening the envelope to carry one domain's extra
    // field is how a resolution comes to be shaped like anything.
    const resolution = result.meta.answerability.resolution as ContactIdentityResolution | null
    expect(resolution?.alternatives).toHaveLength(3)
    expect(result.meta.limitations[0]).toBe(result.meta.answerability.directive)
    // The people are still in hand; the read refuses to pick, it does not withhold.
    expect(result.records).toHaveLength(3)
  })

  it('does not turn several matches into a refusal for a list contract', async () => {
    const adapter = new ContactReadAdapter(
      gateway({
        async list() {
          return listResult({
            contacts: [contactPreview(1), contactPreview(2)],
            matched: 2,
            nameTokens: ['mueller'],
          })
        },
      })
    )
    const result = await adapter.read(request({ answerContract: 'list', name: 'Müller' }))

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.resolution).toBeNull()
    expect(result.meta.limitations).toEqual(
      expect.arrayContaining([expect.stringContaining('matched 2 contacts')])
    )
  })

  it('answers a reverse address lookup that found nobody, from an exhausted scan', async () => {
    const adapter = new ContactReadAdapter(
      gateway({
        async byEmail() {
          return byEmailResult({ matched: 0 })
        },
      })
    )
    const result = await adapter.read(
      request({ answerContract: 'fact', readMode: 'by_email', email: 'nobody@example.com' })
    )

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.reason_code).toBe('authoritative_negative')
    expect(result.meta.answerability.resolution?.method).toBe('verbatim_email')
  })

  it('treats a detail read as the population of one record', async () => {
    const adapter = new ContactReadAdapter(gateway())
    const result = await adapter.read(
      request({ answerContract: 'fact', readMode: 'detail', recordRef: `person:${ERIKA}` })
    )

    expect(result.meta.answerability.executed_shape).toBe('contact.detail')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.source_refs).toEqual([`person:${ERIKA}`])
    expect(result.records[0]).toMatchObject({ ref: `person:${ERIKA}`, record_version: 7 })
  })

  it('reports a reference that names nobody as not found, not as an empty read', async () => {
    const adapter = new ContactReadAdapter(
      gateway({
        async detail() {
          return detailResult(false)
        },
      })
    )
    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: `person:${ERIKA}` }))
    ).rejects.toBeInstanceOf(ReadAdapterRequestError)
  })
})

describe('ContactReadAdapter disclosed refusals', () => {
  for (const [contract, shape] of [
    ['relationship', 'contact.relationship_unavailable'],
    ['explain', 'contact.interpretive_unavailable'],
    ['research', 'contact.interpretive_unavailable'],
    ['aggregate', 'contact.aggregate_unavailable'],
  ] as const) {
    it(`runs no query for ${contract} and says so in the first line`, async () => {
      let ran = false
      const adapter = new ContactReadAdapter(
        gateway({
          async list() {
            ran = true
            return listResult({})
          },
        })
      )
      const result = await adapter.read(request({ answerContract: contract }))

      expect(ran, 'a refused contract must not execute a query').toBe(false)
      expect(result.meta.answerability.executed_shape).toBe(shape)
      expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
      expect(result.meta.answerability.reason_code).toBe('no_shape_serves_contract')
      // The directive leads; the domain-specific reason follows it. A caveat printed under the data
      // is a caveat that gets skipped.
      expect(result.meta.limitations[0]).toBe(result.meta.answerability.directive)
      expect(result.meta.limitations).toHaveLength(2)
    })
  }

  it('names the measured graph gap when it refuses a relationship question', async () => {
    const adapter = new ContactReadAdapter(gateway())
    const result = await adapter.read(request({ answerContract: 'relationship' }))

    expect(result.meta.limitations[1]).toContain('relationship graph')
  })
})

describe('ContactReadAdapter envelope', () => {
  it('carries the domain stage timings through, named for what this domain does', async () => {
    const adapter = new ContactReadAdapter(gateway())
    const result = await adapter.read(request())

    expect(result.meta.stage_timings).toEqual(TIMINGS)
  })

  it('reports no stage timings for a read that ran nothing', async () => {
    // Zeros would say "these stages ran and cost nothing", which is a different claim.
    const adapter = new ContactReadAdapter(gateway())
    const result = await adapter.read(request({ answerContract: 'aggregate' }))

    expect(result.meta.stage_timings).toBeUndefined()
  })

  it('records the question and never reads it', async () => {
    // The invariant that keeps "takes a question AND filters" from degenerating into "the question
    // is enough": for fixed filters the output is byte-identical with and without it.
    const adapter = new ContactReadAdapter(gateway())
    const withQuestion = await adapter.read(
      request({ question: 'Welche Kontakte habe ich bei Muster & Partner?' })
    )
    const withoutQuestion = await adapter.read(request())

    expect(JSON.stringify(withQuestion)).toBe(JSON.stringify(withoutQuestion))
  })

  it('passes the model-supplied selectors through unchanged', async () => {
    const seen: unknown[] = []
    const adapter = new ContactReadAdapter(
      gateway({
        async list(input) {
          seen.push(input)
          return listResult({})
        },
      })
    )
    await adapter.read(request({ name: 'Erika Muster', count: 25 }))

    expect(seen[0]).toMatchObject({ tenantId: TENANT, name: 'Erika Muster', count: 25 })
  })

  it('keeps a full page far inside the read-result budget', async () => {
    // Measured, not asserted from intent: two 75-KB read results took a turn down with a provider
    // HTTP 400. The broker caps workspace.read at 65,536 bytes. A full 100-record page of this
    // fixture — deliberately long names, addresses and company — serializes to 24,190 bytes, so the
    // ceiling here is half the broker cap: enough headroom that a field added later has to be
    // argued for rather than slipped in.
    const adapter = new ContactReadAdapter(
      gateway({
        async list() {
          return listResult({
            contacts: Array.from({ length: 100 }, (_, index) => contactPreview(index + 1)),
            matched: 100,
          })
        },
      })
    )
    const result = await adapter.read(request({ count: 100 }))
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8')

    expect(result.records).toHaveLength(100)
    expect(bytes).toBeLessThan(32_768)
  })

  it('keeps the default page well under 10 KB', async () => {
    const adapter = new ContactReadAdapter(
      gateway({
        async list() {
          return listResult({
            contacts: Array.from({ length: 10 }, (_, index) => contactPreview(index + 1)),
            matched: 10,
          })
        },
      })
    )
    const result = await adapter.read(request())

    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(4_000)
  })
})

describe('external source fallback after exhausted zero-result CRM reads', () => {
  const externalRef = 'external_contact:00000000-0000-4000-8000-000000000010'
  const sourceRecord = {
    ref: externalRef,
    record_type: 'external_contact' as const,
    crm_contact: false as const,
    display_name: 'Lina Beispiel',
    given_name: 'Lina',
    family_name: 'Beispiel',
    emails: ['lina@example.test'],
    phones: ['+43 123'],
    company: null,
    source_provider: 'google',
    source_account_ref: 'integration_account:00000000-0000-4000-8000-000000000003',
    source_version: 'etag-1',
    linked_person_refs: [],
    source_records: [
      {
        ref: externalRef,
        display_name: 'Lina Beispiel',
        given_name: 'Lina',
        family_name: 'Beispiel',
        company: null,
        emails: ['lina@example.test'],
        phones: ['+43 123'],
        source_provider: 'google',
        source_account_ref: 'integration_account:00000000-0000-4000-8000-000000000003',
        source_version: 'etag-1',
      },
    ],
  }
  function sources(
    input: ExternalContactSourceInput,
    records: ExternalContactSourceResult['records'] = [sourceRecord]
  ): ExternalContactSourceResult {
    return {
      executed_shape: input.email ? 'contact.external.by_email' : 'contact.external.list',
      records,
      continuation: { supported: true, token: null },
      coverage: {
        returned_count: records.length,
        requested_count: input.count ?? 10,
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: input.crmNegativeClaimsAllowed === true,
        examined_count: records.length,
      },
      limitations: [],
      stage_timings: TIMINGS,
    }
  }
  it.each(['list', 'by_email'] as const)(
    'searches authorized synchronized sources before an absence claim (%s)',
    async (readMode) => {
      const calls: ExternalContactSourceInput[] = []
      const adapter = new ContactReadAdapter(
        gateway({
          list: async () => listResult({ contacts: [], matched: 0 }),
          byEmail: async () => byEmailResult({ matched: 0 }),
          externalSources: async (input) => {
            calls.push(input)
            return sources(input)
          },
        })
      )
      const result = await adapter.read(
        request({
          readMode,
          ...(readMode === 'list' ? { name: 'Lina Beispiel' } : { email: 'lina@example.test' }),
        })
      )
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        tenantId: TENANT,
        userId: USER,
        crmNegativeClaimsAllowed: true,
      })
      expect(result.records[0]).toMatchObject({ ref: externalRef, crm_contact: false })
      expect(result.meta.source_refs).toEqual([externalRef])
      expect(result.meta.answerability.resolution).toBeNull()
      expect(JSON.stringify(result.records)).not.toContain(
        'person:00000000-0000-4000-8000-000000000010'
      )
    }
  )
  it('does not broaden a positive CRM lookup or a partial CRM scan', async () => {
    let calls = 0
    const externalSources = async (input: ExternalContactSourceInput) => {
      calls++
      return sources(input)
    }
    await new ContactReadAdapter(gateway({ externalSources })).read(request({ name: 'Lina' }))
    await new ContactReadAdapter(
      gateway({
        list: async () => listResult({ contacts: [], matched: 0, exhausted: false }),
        externalSources,
      })
    ).read(request({ name: 'Lina' }))
    expect(calls).toBe(0)
  })
  it.each(['missing', 'failed', 'withheld'] as const)(
    'never treats unavailable or withheld external coverage as absence (%s)',
    async (mode) => {
      const externalSources =
        mode === 'missing'
          ? undefined
          : mode === 'failed'
            ? async () => {
                throw new Error('source denied')
              }
            : async (input: ExternalContactSourceInput) => ({
                ...sources(input, []),
                coverage: { ...sources(input, []).coverage, negative_claims_allowed: false },
              })
      const result = await new ContactReadAdapter(
        gateway({ list: async () => listResult({ contacts: [], matched: 0 }), externalSources })
      ).read(request({ name: 'Lina' }))
      expect(result.records).toEqual([])
      expect(result.meta.coverage.negative_claims_allowed).toBe(false)
      expect(result.meta.answerability.reason_code).not.toBe('authoritative_negative')
    }
  )
  it('continues an authenticated external-source page without re-reading the CRM population', async () => {
    const cursor = sealReadCursor({
      scope: { tenantId: TENANT, actorId: USER },
      adapter: 'contact',
      shape: 'contact.external.list',
      binding: readCursorBinding([['lina'], null]),
      position: { id: '00000000-0000-4000-8000-000000000010' },
    })
    let crmReads = 0
    let usedCursor: string | undefined
    const result = await new ContactReadAdapter(
      gateway({
        list: async () => {
          crmReads++
          throw new Error('CRM re-read')
        },
        externalSources: async (input) => {
          usedCursor = input.cursor
          return sources(input)
        },
      })
    ).read(request({ name: 'Lina', cursor }))
    expect(crmReads).toBe(0)
    expect(usedCursor).toBe(cursor)
    expect(result.records[0]).toMatchObject({ ref: externalRef })
  })
  it('keeps a withheld CRM population from becoming an external-source absence proof', async () => {
    let proof: boolean | undefined
    const crm = listResult({ contacts: [], matched: 0 })
    crm.coverage.negative_claims_allowed = false
    const result = await new ContactReadAdapter(
      gateway({
        list: async () => crm,
        externalSources: async (input) => {
          proof = input.crmNegativeClaimsAllowed
          return sources(input, [])
        },
      })
    ).read(request({ name: 'Lina' }))
    expect(proof).toBe(false)
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })
})
