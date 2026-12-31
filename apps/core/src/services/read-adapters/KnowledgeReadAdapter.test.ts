import {
  WIKI_OMISSION_REASONS,
  WIKI_SECTION_KEYS,
  type ObjectWikiPage,
  type WikiItem,
  type WikiSectionKey,
  type WikiSectionOverflow,
} from '@sara/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildInternalReadResult,
  WorkspaceReadInternalExecutor,
} from '../../toolbroker/internal/InternalCapabilityExecutors'
import type { ToolBrokerIntent } from '../../toolbroker/types'
import { mailIndexCoverageModelFacts } from '../../toolbroker/ReadCoverageModelView'
import { enforceCanonicalAgentToolResultBudget } from '../../ai-employees/canonical/runtime/toolResultBudget'
import type { ReadAdapterRegistry } from './ReadAdapterRegistry'
import { encodeReadOffsetCursor, readCursorBinding, ReadCursorStaleError, type ReadAdapterResult } from './ReadAdapter'

import type { ContactListInput, ContactListResult } from '../retrieval/ContactReadGatewayService'
import {
  ObjectWikiRolloutDeniedError,
  ObjectWikiSubjectNotFoundError,
} from '../semantic-memory/wiki/ObjectWikiProjectionService'
import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import {
  KnowledgeReadAdapter,
  KNOWLEDGE_BROKER_ENVELOPE_BYTES,
  KNOWLEDGE_TOOL_RESULT_BYTE_CONTRACT,
  selectKnowledgeReadShape,
  type KnowledgeContactResolverPort,
  type KnowledgeObjectWikiReadPort,
  type KnowledgeWorkspaceReadInput,
} from './KnowledgeReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'
import type { PlanMirrorRecords } from './PlanMirrorRecords'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const NORA = '22222222-2222-4222-8222-222222222222'
const INITIATIVE = '33333333-3333-4333-8333-333333333333'
const PROJECTION = '44444444-4444-4444-8444-444444444444'

/** Exercise the productive executor and normalizer, then the actual model wire budget. */
async function expectCompleteBrokerWire(result: ReadAdapterResult<Record<string, unknown>>) {
  const executor = new WorkspaceReadInternalExecutor({
    knowledge: { read: async () => result },
  } as unknown as ReadAdapterRegistry)
  const intent = executor.validateIntent({
    operation: 'read',
    capability_id: executor.capability_id,
    entity: 'workspace',
    mode: 'read',
    result_level: 'preview',
    coverage_goal: 'bounded',
    workspace: {
      domain: 'knowledge',
      answer_contract: 'list',
      record_ref: `person:${NORA}`,
      question: 'Read the complete knowledge page.',
    },
  } as ToolBrokerIntent)
  const execution = await executor.execute({
    tenantId: TENANT,
    requestedBy: USER,
    intent,
    traceId: PROJECTION,
    signal: new AbortController().signal,
  })
  const normalized = buildInternalReadResult({
    intent,
    execution,
    traceId: PROJECTION,
    adapter: { id: 'sara.workspace-read', version: '1.0.0' },
    resource: executor.resource,
  })
  // This shell is InternalCapabilityRead's output plus the canonical workspace tool session id.
  const wire = JSON.stringify(
    {
      broker_run_id: PROJECTION,
      trace_id: PROJECTION,
      capability: {
        id: executor.capability_id,
        version: executor.capability_version,
        adapter_id: 'sara.workspace-read',
        adapter_version: '1.0.0',
      },
      result: normalized,
      suggested_sources: [],
      tool_broker_session_id: PROJECTION,
    },
    null,
    2
  )
  expect(Buffer.byteLength(wire, 'utf8')).toBeLessThanOrEqual(KNOWLEDGE_TOOL_RESULT_BYTE_CONTRACT)
  expect(
    enforceCanonicalAgentToolResultBudget({
      toolName: 'workspace_read',
      result: wire,
      maxResultBytes: KNOWLEDGE_TOOL_RESULT_BYTE_CONTRACT,
    })
  ).toBe(wire)
  expect(normalized.provenance.source_refs).toEqual(result.meta.source_refs)
  if ('historical_search' in result.meta) expect(normalized.read_adapter_meta).toHaveProperty('historical_search', result.meta.historical_search)
  expect(normalized.read_adapter_meta?.continuation).toEqual(result.meta.continuation)
  return JSON.parse(wire).result
}

function wikiItem(index: number, overrides: Partial<WikiItem> = {}): WikiItem {
  return {
    item_key: `wi_${String(index).padStart(24, '0')}`,
    section: 'current',
    statement: `Statement number ${index}.`,
    rendering: 'llm',
    unit_ids: [`u${index}`],
    unit_heads: [{ unit_id: `u${index}`, head_key_hash: 'a'.repeat(64), head_version: 3 }],
    support_state: 'supported',
    confirmation_state: 'user_confirmed',
    contested: false,
    observed_at: '2026-07-29T14:00:00.000Z',
    valid_from: null,
    valid_until: null,
    limitations: [],
    sources: [
      {
        source_ref: 'chat_thread:55555555-5555-4555-8555-555555555555',
        object_type: 'chat_thread',
        label: 'Chat · Nora Sonntag follow-up · 29 Jul 2026 16:00',
        observed_at: '2026-07-29T14:00:00.000Z',
        href: '/chat/55555555-5555-4555-8555-555555555555',
      },
    ],
    last_revision_id: null,
    ...overrides,
  }
}

/**
 * The page's sections, optionally with the `more` a bounded view carries.
 *
 * `more` is real page shape, not decoration: `recent_changes` and `sources` are VIEWS of items the
 * page already holds, so the field is how the renderer says "this view is cut".
 * A fixture that could not express it could not reach the read that narrows to such a section.
 */
function sectionsWith(
  items: Partial<Record<WikiSectionKey, WikiItem[]>>,
  more: Partial<Record<WikiSectionKey, WikiSectionOverflow>> = {}
): ObjectWikiPage['sections'] {
  return WIKI_SECTION_KEYS.map((key) => ({
    key,
    items: items[key] ?? [],
    ...(more[key] ? { more: more[key]! } : {}),
  }))
}

function page(overrides: Partial<ObjectWikiPage> = {}): ObjectWikiPage {
  return {
    schema: 'sara.object-wiki-page.v1',
    subject: {
      object_type: 'contact',
      object_id: NORA,
      object_ref_id: '66666666-6666-4666-8666-666666666666',
      display_name: 'Nora Sonntag',
    },
    language: 'en',
    projection: { projection_id: PROJECTION, head_version: 4, unit_set_hash: 'b'.repeat(64) },
    summary: { statement: 'Nora runs the Wirtschaftsverband.', unit_ids: ['u1'] },
    sections: sectionsWith({ current: [wikiItem(1)], decisions: [wikiItem(2)] }),
    coverage: {
      unit_count: 12,
      source_count: 3,
      contested_count: 0,
      omitted: [],
      complete: true,
    },
    generation: {
      state: 'current',
      in_progress: false,
      reason: null,
      generated_at: '2026-08-30T09:00:00.000Z',
      fingerprint: 'c'.repeat(64),
      prompt_version: 'object-wiki.v1',
      renderer_version: 'renderer.v1',
      model: { provider: 'openai', name: 'gpt-4o-mini' },
      llm_items_accepted: 2,
      llm_items_dropped: {},
      deterministic_items: 0,
      regeneration: {
        status: 'none' as const,
        units_newer_than_page: 0,
        queued_at: null,
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
    },
    actions: { enabled: true, reason: null },
    limitations: [],
    ...overrides,
  }
}

function contactList(input: { matched: number; ref?: string }): ContactListResult {
  const contacts = Array.from({ length: Math.min(input.matched, 5) }, (_, index) => ({
    ref:
      index === 0
        ? (input.ref ?? `person:${NORA}`)
        : `person:7777777${index}-7777-4777-8777-777777777777`,
    display_name: index === 0 ? 'Nora Sonntag' : `Nora Namensvetterin ${index}`,
    primary_email: null,
    emails: [],
    company: null,
  }))
  return {
    schema: 'sara.read-gateway.contact.list.v1',
    executed_shape: 'contact.list',
    status: 'success',
    retrieval: { name_tokens: ['nora'], scan_ceiling: 500 },
    contacts: input.matched === 0 ? [] : contacts,
    matched_person_count: input.matched,
    matched_alternatives: contacts.map((contact) => ({
      person_ref: contact.ref,
      display_name: contact.display_name,
    })),
    coverage: {
      returned_count: input.matched === 0 ? 0 : contacts.length,
      requested_count: 20,
      has_more: false,
      predicate_exhausted: true,
      negative_claims_allowed: true,
      examined_count: 131,
    },
    limitations: [],
    stage_timings: { pool_wait_ms: 1, book_scan_ms: 2, match_ms: 1, enrichment_ms: 0 },
  }
}

/** Both ports, with a call log, because "ran no query" is an assertion and not a comment. */
function harness(
  options: {
    page?: ObjectWikiPage
    pageError?: unknown
    list?: ContactListResult
    language?: 'de' | 'en'
  } = {}
) {
  const calls: { wiki: unknown[]; contacts: ContactListInput[] } = { wiki: [], contacts: [] }
  const wiki: KnowledgeObjectWikiReadPort = {
    read: async (input) => {
      calls.wiki.push(input)
      if (options.pageError) throw options.pageError
      return options.page ?? page()
    },
  }
  const contacts: KnowledgeContactResolverPort = {
    list: async (input) => {
      calls.contacts.push(input)
      return options.list ?? contactList({ matched: 1 })
    },
  }
  return {
    calls,
    adapter: new KnowledgeReadAdapter(wiki, contacts, { language: options.language }),
  }
}

function request(
  overrides: Partial<KnowledgeWorkspaceReadInput> = {}
): KnowledgeWorkspaceReadInput {
  return {
    domain: 'knowledge',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'object',
    objectType: 'contact',
    recordRef: `person:${NORA}`,
    // The shared default every domain gets. It is deliberately NOT `requestedCount`: an object
    // page returns the whole page unless the caller narrowed it themselves.
    count: 3,
    ...overrides,
  }
}

describe('knowledge shape selection: one shape per contract, and it never re-routes', () => {
  it('serves every contract the wiki page can carry from the one page shape', () => {
    for (const contract of ANSWER_CONTRACTS) {
      const shape = selectKnowledgeReadShape({ answerContract: contract, readMode: 'object' })
      expect(shape).toBe(
        contract === 'aggregate' ? 'knowledge.aggregate_unavailable' : 'knowledge.object_page'
      )
    }
  })

  /**
   * Interpretive contracts are SERVED here, unlike contact and company.
   *
   * The wiki page is evidence semantics -- statements over cited units, each carrying its support
   * and confirmation state -- so `explain`, `relationship` and `research` are the questions it was
   * built for. Refusing them and pointing at evidence research would refuse the one domain that
   * holds the material, and the shared interpretive ceiling already stops any of them from
   * becoming the last word.
   */
  it('does not refuse interpretive work the page is made of', () => {
    for (const contract of ['explain', 'relationship', 'research'] as AnswerContract[]) {
      expect(selectKnowledgeReadShape({ answerContract: contract, readMode: 'object' })).toBe(
        'knowledge.object_page'
      )
    }
  })

  it('refuses a count for what it is, whichever read mode asked for it', () => {
    expect(selectKnowledgeReadShape({ answerContract: 'aggregate', readMode: 'search' })).toBe(
      'knowledge.aggregate_unavailable'
    )
  })
})

describe('knowledge refusals: a declared gap runs no query at all', () => {
  it('refuses a search with neither a question nor a subject instead of reading some subject', async () => {
    const { adapter, calls } = harness()
    await expect(
      adapter.read(request({ readMode: 'search', objectType: undefined, recordRef: undefined }))
    ).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('requires a question or an explicit subject'),
    })
    expect(calls.wiki).toEqual([])
    expect(calls.contacts).toEqual([])
  })

  it('refuses a count without counting anything', async () => {
    const { adapter, calls } = harness()
    const result = await adapter.read(request({ answerContract: 'aggregate' }))

    expect(result.meta.query_shape).toBe('knowledge.aggregate_unavailable')
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(calls.wiki).toEqual([])
    expect(result.meta.limitations.join(' ')).toContain('Do not state a number')
  })

  /**
   * "Not switched on" and "nothing recorded" are opposite answers.
   *
   * The rollout cell refuses inside the AU4 read before any statement runs, and the page never
   * exists. Reporting that as an empty read would put "SARA knows nothing about her" where "this
   * tenant cannot read recorded knowledge at all" is the truth.
   */
  it('turns a rollout denial into an honest disabled shape, not an empty page', async () => {
    const { adapter } = harness({
      pageError: new ObjectWikiRolloutDeniedError('reserved_disabled', 'stage_0', 'no decision'),
    })
    const result = await adapter.read(request())

    expect(result.meta.query_shape).toBe('knowledge.disabled')
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.records).toEqual([])
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.limitations.join(' ')).toContain('not switched on for this tenant')
    expect(result.meta.limitations.join(' ')).toContain('Do not report it as an empty result')
  })

  it('reports a subject that does not exist as not_found rather than as an empty page', async () => {
    const { adapter } = harness({
      pageError: new ObjectWikiSubjectNotFoundError('SUBJECT_UNKNOWN'),
    })

    await expect(adapter.read(request())).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringMatching(/not "nothing is known about them"[\s\S]*knowledge search WITHOUT name \(question only\)[\s\S]*CHAT topic_search[\s\S]*does not establish absence/),
    })
    await expect(adapter.read(request())).rejects.toBeInstanceOf(ReadAdapterRequestError)
  })

  /**
   * The two guards recognise the wiki's REAL errors, thrown by the real classes.
   *
   * The adapter matches on the class name and the `code` field rather than on `instanceof`, because
   * `semantic-memory` is a reviewed import boundary and this domain needs the wiki's result, not its
   * module graph. That trade is only safe while the two spellings agree, so the real errors are
   * thrown at it here and an impostor carrying one half is thrown at it too.
   */
  it('does not accept an impostor that carries only half of a wiki error', async () => {
    const impostor = Object.assign(new Error('nope'), { code: 'WIKI_ROLLOUT_DENIED' })
    const { adapter } = harness({ pageError: impostor })

    await expect(adapter.read(request())).rejects.toBe(impostor)
  })
})

describe('knowledge validation: a selector from another read mode is refused by name', () => {
  const cases: Array<[string, Partial<KnowledgeWorkspaceReadInput>, string]> = [
    [
      'search with a section',
      { readMode: 'search', section: 'current' as WikiSectionKey },
      'takes no object-page section',
    ],
    [
      'search with both selectors',
      { readMode: 'search', name: 'Nora Sonntag' },
      'takes record_ref or name, never both',
    ],
    ['object without object_type', { objectType: undefined }, 'requires object_type'],
    ['object without a subject', { recordRef: undefined, name: undefined }, 'requires record_ref'],
    [
      'object with both selectors',
      { name: 'Nora Sonntag' },
      'takes record_ref or name, never both',
    ],
    [
      'a name for an initiative',
      { objectType: 'initiative', recordRef: undefined, name: 'Messeauftritt' },
      'resolves against the person book only',
    ],
    [
      'a section that is not a section',
      { section: 'nonsense' as WikiSectionKey },
      'is not a section of a knowledge page',
    ],
    [
      'a reference of the wrong family',
      { objectType: 'initiative', recordRef: `person:${NORA}` },
      'record_ref must be initiative:<uuid>',
    ],
    [
      'a name for a company',
      { objectType: 'company', recordRef: undefined, name: 'Muster GmbH' },
      'Address a company by record_ref (company:<uuid>)',
    ],
    [
      'an initiative reference for a company',
      { objectType: 'company', recordRef: `initiative:${INITIATIVE}` },
      'record_ref must be company:<uuid>',
    ],
  ]

  for (const [name, overrides, message] of cases) {
    it(`refuses ${name}`, async () => {
      const { adapter, calls } = harness()
      await expect(adapter.read(request(overrides))).rejects.toMatchObject({
        code: 'invalid_request',
        message: expect.stringContaining(message),
      })
      expect(calls.wiki).toEqual([])
    })
  }
})

describe('knowledge resolution: one subject, or no page at all', () => {
  it('reads the page of the one person a name resolved to', async () => {
    const { adapter, calls } = harness({ list: contactList({ matched: 1 }) })
    const result = await adapter.read(
      request({ recordRef: undefined, name: 'Nora Sonntag', answerContract: 'fact' })
    )

    expect(calls.contacts).toEqual([
      { tenantId: TENANT, userId: USER, name: 'Nora Sonntag', activeOnly: true, count: 3, signal: undefined },
    ])
    expect(calls.wiki).toEqual([
      { tenantId: TENANT, userId: USER, objectType: 'contact', objectId: NORA, language: 'en' },
    ])
    expect(result.meta.answerability.resolution?.outcome).toBe('unambiguous')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })

  it('requests only active subjects and keeps an absent contact distinct from absent chat knowledge', async () => {
    const { adapter, calls } = harness({ list: contactList({ matched: 0 }) })
    const result = await adapter.read(request({ recordRef: undefined, name: 'Vera Quandt', answerContract: 'fact' }))
    expect(calls.contacts).toEqual([{ tenantId: TENANT, userId: USER,
      name: 'Vera Quandt', activeOnly: true, count: 3, signal: undefined }])
    expect(calls.wiki).toEqual([])
    expect(result.meta.answerability.resolution?.outcome).toBe('unresolved')
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.limitations.join(' ')).toContain('does not establish that no such person exists or that nothing is recorded')
  })

  it('item1.4 retains the producer-selected canonical subject through the real Broker envelope', async () => {
    const { adapter } = harness({ list: contactList({ matched: 1 }) })
    const result = await adapter.read(request({ recordRef: undefined, name: 'Nora Sonntag', answerContract: 'fact' }))
    expect(result.meta.answerability.resolution).toMatchObject({ outcome: 'unambiguous', resolved_ref: `person:${NORA}` })
    const wireResult = await expectCompleteBrokerWire(result)
    expect(wireResult.read_adapter_meta.answerability.resolution.resolved_ref).toBe(`person:${NORA}`)
  })

  /**
   * A knowledge page is about ONE subject, so an ambiguous name reads nothing.
   *
   * This is the contact rule applied to every contract rather than to `fact` alone, and the
   * difference from `ContactReadAdapter` is the difference between the domains: there the people
   * are the records and several matches are the answer; here they are the subject, and there is no
   * such thing as the recorded knowledge of two people.
   */
  it('reads no page when a name matched several people, and names them back', async () => {
    const { adapter, calls } = harness({ list: contactList({ matched: 3 }) })
    const result = await adapter.read(request({ recordRef: undefined, name: 'Nora' }))

    expect(calls.wiki).toEqual([])
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.answerability.reason_code).toBe('resolution_ambiguous')
    expect(result.meta.answerability.resolution).toMatchObject({
      outcome: 'ambiguous',
      matched_person_count: 3,
      alternatives_count: 3,
    })
    expect(result.meta.limitations.join(' ')).toContain('Nora Namensvetterin 1')
  })

  it('does not turn a name that matched nobody into "nothing is recorded"', async () => {
    const { adapter, calls } = harness({ list: contactList({ matched: 0 }) })
    const result = await adapter.read(request({ recordRef: undefined, name: 'Niemand' }))

    expect(calls.wiki).toEqual([])
    expect(result.meta.answerability.reason_code).toBe('resolution_unresolved')
    expect(result.meta.limitations.join(' ')).toContain(
      'does not establish that no such person exists or that nothing is recorded about them'
    )
  })
})

describe('knowledge records: what the page said, cited, and nothing else', () => {
  it('carries every consumed field of one page item into the record', async () => {
    const { adapter } = harness()
    const result = await adapter.read(request())
    const record = result.records[0] as Record<string, unknown>

    expect(record).toEqual({
      ref: 'wiki_item:wi_000000000000000000000001',
      section: 'current',
      statement: 'Statement number 1.',
      support_state: 'supported',
      confirmation_state: 'user_confirmed',
      // `contested: false` and `valid_until: null` are absent by design: the ordinary case costs a
      // pretty-printed line on every item, and the limitations say once what an absent field means.
      observed_at: '2026-07-29T14:00:00.000Z',
      source_index: [0],
      unit_index: [0],
    })
    expect(result.meta.limitations.join(' ')).toContain("A record without 'contested' is not")
    // The subject and the citations are carried once, not on every record, and they are complete.
    expect(result.meta.knowledge_citations).toEqual({
      subject_ref: `person:${NORA}`,
      subject_name: 'Nora Sonntag',
      sources: [
        {
          index: 0,
          source_ref: 'chat_thread:55555555-5555-4555-8555-555555555555',
          label: 'Chat · Nora Sonntag follow-up · 29 Jul 2026 16:00',
        },
      ],
      units: [
        { index: 0, unit_id: 'u1' },
        { index: 1, unit_id: 'u2' },
      ],
    })
    expect(result.meta.source_refs).toEqual([
      `object_projection:${PROJECTION}`,
      'chat_thread:55555555-5555-4555-8555-555555555555',
    ])
    expect(result.meta.authority).toEqual({
      entity: 'atomic_unit',
      source_of_truth: 'object-wiki-projection',
      tenant_scoped: true,
      read_path: 'canonical_domain_service',
    })
  })

  it('returns one section when one section was asked for, and says the rest exist', async () => {
    const { adapter } = harness()
    const result = await adapter.read(request({ section: 'decisions' }))

    expect(result.records).toHaveLength(1)
    expect((result.records[0] as Record<string, unknown>).section).toBe('decisions')
    expect(result.meta.coverage.examined_count).toBe(1)
  })

  // `environment` is the newest member of WIKI_SECTION_KEYS: third-party
  // person facts render ONLY there, so the chat read has to reach it. The adapter validates and
  // enumerates sections from that array, so this holds by construction -- asserted because a
  // section the model cannot reach is knowledge withheld, and nothing else here would catch a
  // hand-listed section enum reappearing in this adapter.
  it('reads the environment section, the newest key of the page', async () => {
    const { adapter } = harness({
      page: page({
        sections: sectionsWith({ current: [wikiItem(1)], environment: [wikiItem(2)] }),
      }),
    })

    const result = await adapter.read(request({ section: 'environment' }))

    expect(result.records).toHaveLength(1)
    expect((result.records[0] as Record<string, unknown>).section).toBe('environment')
  })

  it('reads an initiative page by its own reference', async () => {
    const initiativePage = page({
      subject: {
        object_type: 'initiative',
        object_id: INITIATIVE,
        object_ref_id: '88888888-8888-4888-8888-888888888888',
        display_name: 'Messeauftritt Wien',
      },
    })
    const { adapter, calls } = harness({ page: initiativePage })
    const result = await adapter.read(
      request({ objectType: 'initiative', recordRef: `initiative:${INITIATIVE}` })
    )

    expect(calls.contacts).toEqual([])
    expect(calls.wiki[0]).toMatchObject({ objectType: 'initiative', objectId: INITIATIVE })
    expect(result.meta.knowledge_citations?.subject_ref).toBe(`initiative:${INITIATIVE}`)
  })

  it('reads a company page by its own reference and names it as a company', async () => {
    // Owner rule: reachable data is never withheld from SARA (addition under AU6.consumer-migration).
    // The reference is the one `workspace_read domain=company` returns, and the page must come
    // back labelled `company:` — never as an initiative, which is what the two-way mapping did.
    const COMPANY = '44444444-4444-4444-8444-444444444444'
    const companyPage = page({
      subject: {
        object_type: 'company',
        object_id: COMPANY,
        object_ref_id: '99999999-9999-4999-8999-999999999999',
        display_name: 'Muster GmbH',
      },
    })
    const { adapter, calls } = harness({ page: companyPage })
    const result = await adapter.read(
      request({ objectType: 'company', recordRef: `company:${COMPANY}` })
    )

    expect(calls.contacts).toEqual([])
    expect(calls.wiki[0]).toMatchObject({ objectType: 'company', objectId: COMPANY })
    expect(result.meta.knowledge_citations?.subject_ref).toBe(`company:${COMPANY}`)
  })

  /** `question` is recorded and never parsed: two reads that differ only in it read the same page. */
  it('reads exactly the same page whatever the question said', async () => {
    const { adapter, calls } = harness()
    const withoutQuestion = await adapter.read(request())
    const withQuestion = await adapter.read(
      request({ question: 'Hat Nora dem Junitermin zugestimmt?' })
    )

    expect(withQuestion.records).toEqual(withoutQuestion.records)
    expect(calls.wiki[0]).toEqual(calls.wiki[1])
  })
})

describe('knowledge answerability: the page state decides what the answer can carry', () => {
  it('is authoritative only while the projection is current and complete', async () => {
    const { adapter } = harness()
    const result = await adapter.read(request({ answerContract: 'fact' }))

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.complete_for_request).toBe(true)
    expect(result.meta.limitations[0]).toContain('Projection generated')
    expect(result.meta.limitations[0]).toContain('12 recorded units')
  })

  /**
   * A stale page is still real and is never the last word.
   *
   * The units moved after this page was written, so every statement in it may have been superseded
   * -- and neither `has_more` nor `predicate_exhausted` can express that, because both are true of a
   * page that is perfectly complete and out of date. `derived_view_current` is the field that can.
   */
  it('drops to partial while the recorded units have moved past the page', async () => {
    const stale = page({
      generation: {
        ...page().generation,
        state: 'stale',
        in_progress: false,
        reason: 'UNITS_CHANGED',
        regeneration: {
          status: 'failed',
          units_newer_than_page: 4,
          queued_at: '2026-08-30T09:05:00.000Z',
          started_at: null,
          last_error_at: '2026-08-30T09:09:00.000Z',
          last_error_reason: 'MODEL_FAILED: no content',
        },
      },
    })
    const { adapter } = harness({ page: stale })
    const result = await adapter.read(request({ answerContract: 'fact' }))

    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.answerability.reason_code).toBe('derived_view_stale')
    expect(result.meta.limitations[0]).toContain('Stale')
    expect(result.meta.limitations[0]).toContain('4 recorded units changed since then')
    // A failed rewrite is disclosed, never swallowed: nothing is coming for this page.
    expect(result.meta.limitations[0]).toContain('The last rewrite FAILED')
    expect(result.meta.limitations[0]).toContain('MODEL_FAILED: no content')
  })

  /**
   * The page is being rewritten right now, and SARA has to SAY so (rule #1,
   *). Before the 0851 ruling this state did not reach the chat
   * read at all -- the read blocked until the rewrite finished, which is what made "Was weisst du
   * ueber Nora?" a 128 s turn.
   */
  it('tells the model the page is mid-rewrite, and since when', async () => {
    const regenerating = page({
      generation: {
        ...page().generation,
        state: 'regenerating',
        in_progress: true,
        reason: 'PROJECTION_INVALIDATED',
        regeneration: {
          status: 'running',
          units_newer_than_page: 12,
          queued_at: '2026-08-30T09:05:00.000Z',
          started_at: '2026-08-30T09:06:30.000Z',
          last_error_at: null,
          last_error_reason: null,
        },
      },
    })
    const { adapter } = harness({ page: regenerating })
    const result = await adapter.read(request({ answerContract: 'fact' }))

    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.answerability.reason_code).toBe('derived_view_stale')
    expect(result.meta.limitations[0]).toContain('Being rewritten')
    expect(result.meta.limitations[0]).toContain('2026-08-30T09:06:30.000Z')
    expect(result.meta.limitations[0]).toContain('12 recorded units changed since then')
    expect(result.meta.limitations[0]).toContain('PREVIOUS rendering')
  })

  it('says so verbatim when the assistant rendering is off', async () => {
    const deterministic = page({
      generation: {
        ...page().generation,
        state: 'deterministic',
        reason: 'WORKLOAD_DISABLED',
        llm_items_accepted: 0,
        deterministic_items: 2,
        regeneration: {
          status: 'none' as const,
          units_newer_than_page: 0,
          queued_at: null,
          started_at: null,
          last_error_at: null,
          last_error_reason: null,
        },
      },
    })
    const { adapter } = harness({ page: deterministic })
    const result = await adapter.read(request({ answerContract: 'fact' }))

    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.limitations[0]).toContain('Deterministic rendering')
    expect(result.meta.limitations[0]).toContain('WORKLOAD_DISABLED')
  })

  /**
   * "Nothing recorded" never becomes "nothing exists" (design §D).
   *
   * An empty page is a statement about what SARA has written down. Negative claims are forbidden
   * for this domain unconditionally, so the shared rule refuses the empty answer rather than
   * handing back an authoritative denial about the world.
   */
  it('refuses to turn an empty page into a denial', async () => {
    const empty = page({
      sections: sectionsWith({}),
      summary: null,
      coverage: { unit_count: 0, source_count: 0, contested_count: 0, omitted: [], complete: true },
    })
    const { adapter } = harness({ page: empty })

    for (const contract of ['fact', 'list', 'verify'] as AnswerContract[]) {
      const result = await adapter.read(request({ answerContract: contract }))
      expect(result.records).toEqual([])
      expect(result.meta.coverage.negative_claims_allowed).toBe(false)
      expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
      expect(result.meta.answerability.reason_code).toBe(
        contract === 'verify' ? 'verify_without_record' : 'empty_without_negative_claim'
      )
      expect(result.meta.limitations.join(' ')).toContain(
        'a statement about what SARA has written down'
      )
    }
  })

  it('keeps the shared interpretive ceiling for the contracts the page is made of', async () => {
    const { adapter } = harness()
    for (const contract of ['explain', 'relationship', 'research'] as AnswerContract[]) {
      const result = await adapter.read(request({ answerContract: contract }))
      expect(result.meta.query_shape).toBe('knowledge.object_page')
      expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
      expect(result.meta.answerability.reason_code).toBe('interpretive_contract_partial_ceiling')
    }
  })

  it('reports omitted units as content behind the window rather than hiding them', async () => {
    const partial = page({
      coverage: {
        unit_count: 150,
        source_count: 9,
        contested_count: 2,
        omitted: [{ reason: 'unit_budget_exceeded', count: 37 }],
        complete: false,
      },
    })
    const { adapter } = harness({ page: partial })
    const result = await adapter.read(request({ answerContract: 'list' }))

    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.coverage.predicate_exhausted).toBe(false)
    // Named as what it is: the PAGE does not cover them, and no further read of it will.
    expect(result.meta.limitations.join(' ')).toContain(
      'The page does not cover 37 recorded units: 37 unit_budget_exceeded'
    )
    expect(result.meta.limitations.join(' ')).toContain('No further read of this page returns them')
    expect(result.meta.limitations.join(' ')).toContain('2 of the recorded units are contested')
    // Nothing of the page is behind a token here: the omission is the page's, not the window's.
    expect(result.meta.continuation).toEqual({ supported: true, token: null })
  })

  /** The current statements of the same contact or initiative, as the Atomic reader delivers them. */
  function beyondPage(omitted: ObjectWikiPage['coverage']['omitted'], objectType: 'contact' | 'initiative' = 'contact') {
    const stored = page({ coverage: { unit_count: 150, source_count: 9, contested_count: 0, omitted, complete: false } })
    if (objectType === 'initiative') stored.subject = { ...stored.subject, object_type: 'initiative', object_id: INITIATIVE }
    const records = ['on-page', 'left-out'].map(name => ({ ref: `atomic_unit:${name}`, sources: [] }))
    const read = vi.fn(async () => ({ records, revision: 'current-v1', examinedCount: 2, omittedCount: 0,
      participation: { considered: 0, without_units: 0, unresolved: 0 } }))
    const adapter = new KnowledgeReadAdapter({ read: async () => stored },
      { list: async () => contactList({ matched: 1 }) }, { atomic: { read } })
    return { adapter, read, records }
  }

  const WITHOUT_STATEMENTS = ['participant_thread_without_units', 'participant_thread_unresolved', 'virtual_units_unavailable']

  it.each(WIKI_OMISSION_REASONS.filter(reason => !WITHOUT_STATEMENTS.includes(reason)))(
    'names the number left out as %s and reaches the current statements with page next', async reason => {
      const { adapter, read, records } = beyondPage(
        [{ reason, count: 37, unit_ids: ['u_missing_0'], thread_ids: ['chat_thread:77777777-7777-4777-8777-777777777777'] }])
      const first = await adapter.read(request())
      const said = first.meta.limitations.join(' ')
      expect(said).toContain(`The page does not cover 37 recorded units: 37 ${reason}. To read them, keep reading with page next`)
      expect(said).not.toContain('u_missing_0')
      expect(said).not.toContain('77777777')
      expect(read).not.toHaveBeenCalled()

      const next = await adapter.read(request({ cursor: first.meta.continuation.token! }))
      expect(next.records.map(record => record.ref)).toEqual(records.map(record => record.ref))
      expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: TENANT, userId: USER, objectType: 'contact', objectId: NORA }))
      expect(next.meta.continuation.token).toBeNull()
    })

  it.each(WITHOUT_STATEMENTS)('names the number left out as %s and offers no empty continuation', async reason => {
    const { adapter } = beyondPage([{ reason, count: 4 }])
    const result = await adapter.read(request())
    expect(result.meta.limitations.join(' ')).toContain(
      `The page does not cover 4 recorded units: 4 ${reason}. No further read of this page returns them`)
    expect(result.meta.continuation).toEqual({ supported: true, token: null })
  })

  it('offers the same way from an initiative page', async () => {
    const { adapter, read, records } = beyondPage([{ reason: 'unit_budget_exceeded', count: 1 }], 'initiative')
    const input = request({ objectType: 'initiative', recordRef: `initiative:${INITIATIVE}` })
    const first = await adapter.read(input)
    const next = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    expect(next.records.map(record => record.ref)).toEqual(records.map(record => record.ref))
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ objectType: 'initiative', objectId: INITIATIVE }))
  })

  it('tells a name search which object read reaches the rest', async () => {
    const { adapter } = beyondPage([{ reason: 'unit_budget_exceeded', count: 1 }])
    const result = await adapter.read(request({ readMode: 'search', recordRef: undefined, name: 'Nora Sonntag' }))
    expect(result.meta.limitations.join(' ')).toContain(
      'repeat this read with read_mode=object, object_type=contact and the same name')
    expect(result.meta.continuation.token).toBeNull()
  })

  /**
   * A unit the summary does not mention is not a unit SARA does not know. The page distinguishes
   * the two by naming what the writer window never saw, and the read has to keep them apart or the
   * answer turns "the summary is silent about this" into "there is no record of this".
   */
  it('separates what the summary does not cover from what the page does not have', async () => {
    const narrated = page({
      coverage: {
        unit_count: 150,
        source_count: 9,
        contested_count: 0,
        omitted: [],
        narrative_excluded: { count: 2, unit_ids: ['u1', 'u2'] },
        complete: true,
      },
    })
    const { adapter } = harness({ page: narrated })
    const result = await adapter.read(request({ answerContract: 'list' }))
    const said = result.meta.limitations.join(' ')

    expect(said).toContain('The summary does not speak for 2 units that are on this page')
    expect(said).toContain('follow the page continuation to read every retained statement')
    expect(said).toContain('This limits the summary, not what SARA knows')
    // Narrative exclusion is not an omission, so the page stays complete and nothing is behind it.
    expect(result.meta.coverage.has_more).toBe(false)
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
  })

  it('supports continuation, and offers no token while nothing is left behind the window', async () => {
    const { adapter } = harness()
    const result = await adapter.read(request())
    expect(result.meta.continuation).toEqual({ supported: true, token: null })
    expect(result.meta.coverage.has_more).toBe(false)
  })

  it('starts contact overviews with distinct work topics and continues every profile record', async () => {
    const make = (index: number, section: WikiSectionKey) => wikiItem(index, {
      section,
      sources: [{ ...wikiItem(index).sources[0]!, source_ref: `email_message:source-${index}` }],
    })
    const identity = [make(1, 'identity'), make(2, 'identity'), make(3, 'identity')]
    const current = make(4, 'current')
    const decision = make(5, 'decisions')
    const changes = make(6, 'recent_changes')
    const { adapter } = harness({ page: page({ sections: sectionsWith({
      identity, current: [current], decisions: [decision], recent_changes: [changes],
    }) }) })
    const first = await adapter.read(request({ requestedCount: 3 }))
    expect(first.records.map((record) => record.ref)).toEqual(
      [identity[0]!, current, decision].map((item) => `wiki_item:${item.item_key}`)
    )
    expect(first.meta.coverage.has_more).toBe(true)
    const second = await adapter.read(request({ requestedCount: 3, cursor: first.meta.continuation.token! }))
    expect(second.meta.continuation.token).toBeNull()
    expect(new Set([...first.records, ...second.records].map((record) => record.ref))).toEqual(
      new Set([...identity, current, decision, changes].map((item) => `wiki_item:${item.item_key}`))
    )
    const filtered = await adapter.read(request({ section: 'identity' }))
    expect(filtered.records.map((record) => record.ref)).toEqual(identity.map((item) => `wiki_item:${item.item_key}`))
  })

  /**
   * A section filter turns a bounded VIEW into a real cut.
   *
   * `recent_changes` and `sources` carry `more`, and on an unfiltered read that is not an omission:
   * every unit behind it renders in its home section, so the page is complete and says so. Narrow
   * the read to one of those sections and the home sections leave the result — the entries the view
   * did not list are now genuinely absent, and `coverage.complete` cannot see it, because the cut
   * belongs to the read rather than to the page. Reporting complete/has_more from the page alone
   * was a rule-#1 violation at the last step: a cut the page HAD disclosed reached the model as a
   * whole answer.
   */
  it('discloses how many entries a filtered section did not list and the read that returns them', async () => {
    const many = Array.from({ length: 70 }, (_, index) => `u_cut_${index}`)
    const { adapter } = harness({
      page: page({
        sections: sectionsWith(
          { current: [wikiItem(1)], recent_changes: [wikiItem(2)] },
          { recent_changes: { count: 70, unit_ids: many, unit_ids_truncated: true } }
        ),
      }),
    })

    const result = await adapter.read(request({ section: 'recent_changes' }))
    const said = result.meta.limitations.join(' ')

    // The three facts that were missing: it is not whole, it is not exhausted, and the reader is
    // told which section did the cutting and how much it cut.
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.coverage.predicate_exhausted).toBe(false)
    expect(result.meta.coverage.complete_for_request).toBe(false)
    expect(said).toContain(
      "The 'recent_changes' section is a bounded VIEW of this page and did not list 70 further entries"
    )
    // A continuation the model can act on: these units are ON the page, so the follow-up is a read
    // without the filter, never a fetch of something missing.
    expect(said).toContain('Those units remain in their home sections')
    expect(said).toContain('read this subject WITHOUT the section filter')
    expect(said).toContain('Do not present this bounded view as complete')
  })

  it('says nothing new about a filtered section that listed everything it holds', async () => {
    const { adapter } = harness({
      page: page({
        sections: sectionsWith({ current: [wikiItem(1)], recent_changes: [wikiItem(2)] }),
      }),
    })

    const result = await adapter.read(request({ section: 'recent_changes' }))
    const said = result.meta.limitations.join(' ')

    expect(result.meta.coverage.has_more).toBe(false)
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(said).not.toContain('bounded VIEW of this page')
    expect(said).toContain('All 1 items of this page are in this result')
  })

  it('leaves an unfiltered read of the same page whole, because the view cut nothing off it', async () => {
    const { adapter } = harness({
      page: page({
        sections: sectionsWith(
          { current: [wikiItem(1)], recent_changes: [wikiItem(2)] },
          { recent_changes: { count: 3, unit_ids: ['u_cut_0', 'u_cut_1', 'u_cut_2'] } }
        ),
      }),
    })

    const result = await adapter.read(request())

    expect(result.meta.coverage.has_more).toBe(false)
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.meta.limitations.join(' ')).not.toContain('bounded VIEW of this page')
  })
})

describe('knowledge budgets: the whole page, and a followable bound when it does not fit', () => {
  /** A page shaped like the owner tenant's real one: 128-character statements, two cited units. */
  function realisticPage(items: number): ObjectWikiPage {
    return page({
      sections: sectionsWith({
        current: Array.from({ length: items }, (_, index) =>
          wikiItem(index + 1, {
            statement:
              'Nora Sonntag confirmed the June date for the Wirtschaftsverband review and asked for the slides a week ahead.',
            unit_ids: [`u${index}a`, `u${index}b`],
          })
        ),
      }),
    })
  }

  function bigPage(items: number, statementChars = 400): ObjectWikiPage {
    return page({
      sections: sectionsWith({
        current: Array.from({ length: items }, (_, index) =>
          wikiItem(index + 1, {
            statement: 'x'.repeat(statementChars),
            unit_ids: Array.from({ length: 12 }, (_, u) => `u${index}_${u}`),
            sources: Array.from({ length: 9 }, (_, s) => ({
              source_ref: `email_message:9999999${s}-9999-4999-8999-999999999999`,
              object_type: 'email_message',
              label: `E-Mail · Re: Angebot Wirtschaftsverband Wien · m.mueller@example.test · ${s} Aug`,
              observed_at: '2026-08-03T08:00:00.000Z',
              href: null,
            })),
          })
        ),
      }),
    })
  }

  /**
   * The whole page, because nobody asked for less.
   *
   * The measured defect: the owner asked "Was weisst du ueber Nora?", the read
   * returned 20 of 147 items behind a `has_more` the model could not follow, and SARA answered as
   * if that were everything. An omitted `count` is not a request for 20 -- it is no request at all,
   * and the page of one subject is what this shape is for.
   */
  it('returns the whole page when the caller narrowed nothing', async () => {
    const stored = realisticPage(90)
    const { adapter } = harness({ page: stored })
    const all = stored.sections.flatMap(section => section.items.map(item => `wiki_item:${item.item_key}`))
    const first = await adapter.read(request())

    // 90 items no longer fit one answer; the rest has to follow without a gap or a double.
    expect(first.records.length).toBeGreaterThanOrEqual(80)
    expect(first.records.length).toBeLessThan(90)
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.limitations.join(' ')).toContain(`gekürzt: ${90 - first.records.length} weitere`)
    const rest = await adapter.read(request({ cursor: first.meta.continuation.token! }))
    expect([...first.records, ...rest.records].map(record => record.ref)).toEqual(all)
    expect(rest.meta.coverage.has_more).toBe(false)
    expect(rest.meta.coverage.predicate_exhausted).toBe(true)
    expect(rest.meta.continuation).toEqual({ supported: true, token: null })
  })

  /**
   * The owner tenant's real page, at the shape the renderer produces.
   *
   * Measured 2026-09-05 against the stored projection: 147 items, and the read that used to hand
   * over 20 of them now hands over 69 in the first result and the remaining 78 across two
   * followable pages. The assertion is deliberately a floor and not the exact number — the fit
   * depends on the statements — but 20 must never be it again.
   */
  it('carries a real 147-item page far past the twenty it used to stop at', async () => {
    const { adapter } = harness({ page: realisticPage(147) })
    const result = await adapter.read(request())

    expect(result.records.length).toBeGreaterThanOrEqual(60)
    expect(result.meta.coverage.examined_count).toBe(147)
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.continuation.token).toBeTruthy()
  })

  it('narrows only when the caller set a count, and says whose bound it was', async () => {
    const { adapter } = harness({ page: realisticPage(147) })
    const result = await adapter.read(request({ requestedCount: 5 }))

    expect(result.records).toHaveLength(5)
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.limitations.join(' ')).toContain('because count=5 bounded this read')
    expect(result.meta.continuation.token).toBeTruthy()
  })

  /**
   * Every citation, kept -- and that is what pays for the complete page.
   *
   * The four-source and eight-unit per-item caps are gone: they existed because a repeated source
   * LABEL cost 60 bytes on every record, and the shared index carries each label once. A citation
   * list quietly cut is a citation list that cannot be checked, so the worst-case item now cites
   * all nine of its sources and all twelve of its units.
   */
  it('trims no citation from any item, however many it carries', async () => {
    const { adapter } = harness({ page: bigPage(3) })
    const result = await adapter.read(request())
    const record = result.records[0] as { source_index: number[]; unit_index: number[] }
    const citations = result.meta.knowledge_citations!

    expect(record.source_index).toHaveLength(9)
    expect(record.unit_index).toHaveLength(12)
    expect(citations.sources).toHaveLength(9)
    expect(citations.units).toHaveLength(36)
    // Indexes resolve, and they resolve to the citation the page actually carried.
    expect(citations.sources[record.source_index[0]!]!.source_ref).toBe(
      'email_message:99999990-9999-4999-8999-999999999999'
    )
    expect(citations.units[record.unit_index[0]!]!.unit_id).toBe('u0_0')
    expect(result.meta.limitations.join(' ')).toContain('none are trimmed')
  })

  /**
   * The one bound left, measured the way the runtime measures it.
   *
   * `workspace_read` declares `max_result_bytes: 65_536` against the pretty-printed broker
   * envelope, and overshooting it is not a trim: the harness replaces the whole result with a byte
   * prefix, cutting `coverage` and `warnings` -- the fields that would have said something was cut.
   * So the read stops below the contract and hands back a token for the rest.
   */
  it('stops at the byte contract rather than letting the harness cut the result', async () => {
    const { adapter } = harness({ page: bigPage(400) })
    const result = await adapter.read(request())

    // The size the runtime will measure: this envelope pretty printed, plus the broker's second
    // copy of the limitations and the source refs, plus its fixed scaffolding.
    const pretty = (value: unknown): number =>
      Buffer.byteLength(JSON.stringify(value, null, 2), 'utf8')
    const modelBytes =
      pretty(result) +
      pretty(result.meta.limitations) +
      pretty(result.meta.source_refs) +
      KNOWLEDGE_BROKER_ENVELOPE_BYTES
    expect(modelBytes).toBeLessThanOrEqual(KNOWLEDGE_TOOL_RESULT_BYTE_CONTRACT)
    expect(result.records.length).toBeGreaterThan(20)
    expect(result.records.length).toBeLessThan(400)
    expect(result.meta.coverage.has_more).toBe(true)
    const said = result.meta.limitations.join(' ')
    expect(said).toContain(
      `did not fit the ${KNOWLEDGE_TOOL_RESULT_BYTE_CONTRACT}-byte workspace_read result contract`
    )
    expect(said).toContain('knowledge_cursor')
    expect(result.meta.continuation.token).toBeTruthy()
  })

  /**
   * A `has_more` that cannot be followed is the defect, not the feature.
   *
   * The cursor walks the page to its end, every item exactly once and in page order, and the last
   * page offers no token instead of pointing past the end.
   */
  it('pages the rest of a large page to the end, once each and in order', async () => {
    const { adapter } = harness({ page: bigPage(400) })
    const seen: string[] = []
    let cursor: string | undefined
    let reads = 0
    for (;;) {
      const result = await adapter.read(request({ cursor }))
      reads += 1
      seen.push(...result.records.map((record) => String(record.ref)))
      expect(result.meta.coverage.returned_count).toBeGreaterThan(0)
      cursor = result.meta.continuation.token ?? undefined
      if (!cursor) {
        expect(result.meta.coverage.has_more).toBe(false)
        break
      }
      expect(reads).toBeLessThan(20)
    }

    expect(reads).toBeGreaterThan(1)
    expect(seen).toHaveLength(400)
    expect(new Set(seen).size).toBe(400)
    expect(seen[0]).toBe('wiki_item:wi_000000000000000000000001')
  })

  it('refuses a cursor minted on a different read instead of paging the wrong page', async () => {
    const { adapter } = harness({ page: bigPage(400) })
    const first = await adapter.read(request())
    const token = first.meta.continuation.token!

    // Same subject, different bound: the cursor belongs to the read that minted it and to nothing
    // else. Continuing here would page a window nobody walked.
    await expect(adapter.read(request({ cursor: token, requestedCount: 10 }))).rejects.toThrow(
      /issued for a different read/
    )
    await expect(adapter.read(request({ cursor: 'not-a-token' }))).rejects.toThrow(
      /not a continuation token this read issued/
    )
  })

  it('A:G12 refuses a moved offset and another actor, and resumes the untouched token', async () => {
    const { adapter, calls } = harness({ page: bigPage(400) })
    const token = (await adapter.read(request())).meta.continuation.token!
    const [format, body, mac] = token.split('.')
    const decoded = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))
    decoded.p = { ...decoded.p, o: decoded.p.o + 50 }
    const moved = `${format}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${mac}`

    await expect(adapter.read(request({ cursor: moved }))).rejects.toMatchObject({
      code: 'stale_cursor',
      reason: 'unverified',
      field: 'knowledge_cursor',
    })
    await expect(
      adapter.read(request({ cursor: token, userId: '10000000-0000-4000-8000-000000000002' }))
    ).rejects.toMatchObject({ code: 'stale_cursor', reason: 'unverified' })
    const resumed = await adapter.read(request({ cursor: token }))
    expect(resumed.records.length).toBeGreaterThan(0)
    // Both refused cursors stop before any page is read; the first page and the resumed one each
    // read the wiki under the current scope.
    expect(calls.wiki).toHaveLength(2)
    expect(calls.wiki[1]).toMatchObject({ tenantId: TENANT, userId: USER })
  })

  it('A:G11 refuses a cursor once the page was regenerated, instead of mixing two renderings', async () => {
    const token = (await harness({ page: bigPage(400) }).adapter.read(request())).meta.continuation
      .token!
    const regenerated = harness({ page: bigPage(400, 401) }).adapter
    const refused = await regenerated.read(request({ cursor: token })).then(
      () => null,
      (error: unknown) => error
    )
    expect(refused).toBeInstanceOf(ReadCursorStaleError)
    expect(refused).toMatchObject({ reason: 'revision_changed' })
    expect((refused as Error).message).toMatch(/the page itself changed/)
  })

  it('pages one section as its own window, and says which items they are', async () => {
    const { adapter } = harness({
      page: page({
        sections: sectionsWith({
          current: Array.from({ length: 4 }, (_, index) => wikiItem(index + 1)),
          decisions: Array.from({ length: 2 }, (_, index) => wikiItem(index + 10)),
        }),
      }),
    })
    const result = await adapter.read(request({ section: 'decisions' }))

    expect(result.records).toHaveLength(2)
    expect(result.meta.coverage.examined_count).toBe(2)
    expect(result.meta.limitations.join(' ')).toContain(
      'All 2 items of this page are in this result'
    )
  })

  it('names the language it rendered in, since a knowledge read carries no locale', async () => {
    const { adapter, calls } = harness({ language: 'de', page: page({ language: 'de' }) })
    const result = await adapter.read(request())

    expect(calls.wiki[0]).toMatchObject({ language: 'de' })
    expect(result.meta.limitations.join(' ')).toContain("Page rendered in 'de'")
  })

  it('names the stages it actually has', async () => {
    const { adapter } = harness()
    const result = await adapter.read(request({ recordRef: undefined, name: 'Nora Sonntag' }))

    expect(Object.keys(result.meta.stage_timings ?? {})).toEqual(['resolve_ms', 'projection_ms'])
  })
})

describe('knowledge full-content continuation', () => {
  it.each(['statement', 'sources_and_caveats'])(
    'recovers the full page transport above the 262144-byte persistence cap for %s, including Unicode and provenance',
    async (kind) => {
      const text = 'Details 🧠漢字 and escaped "quotes". '.repeat(5000)
      const item = wikiItem(
        1,
        kind === 'statement'
          ? { statement: text }
          : { limitations: [text], sources: [{ ...wikiItem(1).sources[0]!, label: text }] }
      )
      const current = page({
        projection: null,
        sections: sectionsWith({ current: [item, wikiItem(2)] }),
      })
      // Large mandatory page metadata must travel through continuation too, not overflow the envelope.
      current.limitations = [text]
      // The canonical input/persistence path is deliberately outside this transport proof.
      // Once a full page reaches the existing read port, its size does not lose content.
      expect(Buffer.byteLength(JSON.stringify(current), 'utf8')).toBeGreaterThan(262_144)
      const { adapter, calls } = harness({ page: current })
      let cursor: string | undefined
      let assembled = ''
      let offset = 0
      let reads = 0
      const returned: string[] = []
      do {
        const result = await adapter.read(request({ cursor }))
        await expectCompleteBrokerWire(result)
        for (const record of result.records) {
          const fragment = record.content_fragment as
            | {
                encoding: string
                offset_unit: string
                offset: number
                end: number
                total: number
                text: string
              }
            | undefined
          if (record.ref === `wiki_item:${item.item_key}` && fragment) {
            expect(fragment.encoding).toBe('json')
            expect(fragment.offset_unit).toBe('unicode_code_point')
            expect(fragment.offset).toBe(offset)
            expect(Array.from(fragment.text)).toHaveLength(fragment.end - fragment.offset)
            assembled += fragment.text
            offset = fragment.end
            expect(result.meta.coverage.predicate_exhausted).toBe(false)
            expect(result.meta.limitations.join(' ')).toContain('Tell the user')
            if (fragment.end === fragment.total) returned.push(String(record.ref))
          }
        }
        cursor = result.meta.continuation.token ?? undefined
        current.generation.generated_at = new Date(Date.UTC(2026, 8, 9, 0, 0, reads)).toISOString()
        reads += 1
        expect(reads).toBeLessThan(100)
      } while (cursor)
      expect(reads).toBeGreaterThan(1)
      expect(calls.wiki).toHaveLength(reads)
      expect(returned).toEqual([`wiki_item:${item.item_key}`])
      expect(JSON.parse(assembled)).toEqual({
        section: 'current',
        item,
        page_context: {
          subject: current.subject,
          summary: current.summary,
          coverage: current.coverage,
          limitations: current.limitations,
          renderer_version: current.generation.renderer_version,
          generation: {
            ...current.generation,
            generated_at: current.projection ? current.generation.generated_at : null,
          },
          section_overflow: null,
        },
      })
    }
  )

  it('keeps item caveats and all legacy loss flags visible to SARA', async () => {
    const current = page({
      limitations_truncated: true,
      sections: sectionsWith({
        current: [
          wikiItem(1, {
            limitations: ['A specific caveat'],
            statement_truncated: true,
            limitations_truncated: true,
          }),
        ],
      }),
    })
    const result = await harness({ page: current }).adapter.read(request())
    expect(result.records[0]).toMatchObject({
      limitations: ['A specific caveat'],
      statement_truncated: true,
      limitations_truncated: true,
    })
    expect(result.meta.limitations.join(' ')).toContain('legacy shortened statements or caveats')
    expect(result.meta.coverage.predicate_exhausted).toBe(false)
  })

  it.each(['tenant', 'user', 'content', 'selector', 'generation'])(
    'refuses a continuation after its %s binding changes',
    async (change) => {
      const current = page({
        projection: null,
        sections: sectionsWith({ current: [wikiItem(1), wikiItem(2)] }),
      })
      const { adapter } = harness({ page: current })
      const first = await adapter.read(request({ requestedCount: 1 }))
      const cursor = first.meta.continuation.token!
      const next = request({ requestedCount: 1, cursor })
      if (change === 'tenant') next.tenantId = 'another-tenant'
      if (change === 'user') next.userId = 'another-user'
      if (change === 'content')
        current.sections.find((section) => section.key === 'current')!.items[0]!.statement =
          'Changed source snapshot'
      if (change === 'selector') next.section = 'decisions'
      if (change === 'generation') current.generation.reason = 'SOURCE_ADMISSION_CHANGED'
      await expect(adapter.read(next)).rejects.toBeInstanceOf(ReadAdapterRequestError)
    }
  )

  it('calls the canonical read again and returns no content when access was revoked', async () => {
    let revoked = false
    const wiki: KnowledgeObjectWikiReadPort = {
      read: async () => {
        if (revoked) throw new ObjectWikiSubjectNotFoundError('SUBJECT_UNKNOWN')
        return page()
      },
    }
    const adapter = new KnowledgeReadAdapter(wiki, {
      list: async () => contactList({ matched: 1 }),
    })
    const first = await adapter.read(request({ requestedCount: 1 }))
    revoked = true
    await expect(
      adapter.read(request({ requestedCount: 1, cursor: first.meta.continuation.token! }))
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('refuses a legacy cursor explicitly instead of treating it as a current snapshot', async () => {
    const cursor = Buffer.from(
      JSON.stringify({ v: 1, s: 'knowledge.object_page', b: 'old', o: 1 })
    ).toString('base64url')
    await expect(harness().adapter.read(request({ cursor }))).rejects.toThrow('omit it to start')
  })
})

it('continues oversized metadata of an empty page and ends the logical traversal truthfully', async () => {
  const current = page({ sections: sectionsWith({}), limitations: ['Metadata 🧠. '.repeat(15000)] })
  const { adapter } = harness({ page: current })
  let cursor: string | undefined
  let complete = ''
  let offset = 0
  let reads = 0
  do {
    const result = await adapter.read(request({ cursor }))
    const fragment = result.records[0]!.content_fragment as {
      offset: number
      end: number
      total: number
      text: string
    }
    expect(result.records[0]!.ref).toBe(`wiki_page:${NORA}`)
    expect(fragment.offset).toBe(offset)
    complete += fragment.text
    offset = fragment.end
    expect(result.meta.source_refs).toEqual([`object_projection:${PROJECTION}`])
    await expectCompleteBrokerWire(result)
    cursor = result.meta.continuation.token ?? undefined
    expect(result.meta.coverage.has_more).toBe(Boolean(cursor))
    expect(result.meta.coverage.predicate_exhausted).toBe(!cursor)
    reads++
    expect(reads).toBeLessThan(30)
  } while (cursor)
  expect(reads).toBeGreaterThan(1)
  expect(JSON.parse(complete)).toEqual({
    section: null,
    item: null,
    page_context: {
      subject: current.subject,
      summary: current.summary,
      coverage: current.coverage,
      limitations: current.limitations,
      renderer_version: current.generation.renderer_version,
      generation: {
        ...current.generation,
        generated_at: current.projection ? current.generation.generated_at : null,
      },
      section_overflow: null,
    },
  })
})

it.each(['legacy', 'source-admission-changed'])(
  'retains actual %s disclosure through oversized fragments',
  async (kind) => {
    const current = page({
      sections: sectionsWith({
        current: [
          wikiItem(1, {
            statement: 'Retained knowledge 🧠. '.repeat(16000),
            ...(kind === 'legacy' ? { statement_truncated: true } : {}),
          }),
        ],
      }),
    })
    current.generation.state = 'deterministic'
    current.generation.reason = kind === 'legacy' ? 'WORKLOAD_DISABLED' : 'SOURCE_ADMISSION_CHANGED'
    current.coverage.omitted = [
      { reason: 'head_limit', count: 2, unit_ids: ['u-omitted'], unit_ids_truncated: true },
    ]
    current.coverage.complete = false
    const { adapter } = harness({ page: current })
    let cursor: string | undefined
    let complete = ''
    do {
      const result = await adapter.read(request({ cursor }))
      await expectCompleteBrokerWire(result)
      expect(result.meta.limitations.join(' ')).toContain(current.generation.reason)
      expect(result.meta.limitations.join(' ')).toContain('Tell the user')
      expect(result.meta.limitations.join(' ')).toContain('bounded lineage')
      if (kind === 'legacy') expect(result.meta.limitations.join(' ')).toContain('legacy shortened')
      complete += (result.records[0]!.content_fragment as { text: string }).text
      cursor = result.meta.continuation.token ?? undefined
    } while (cursor)
    const decoded = JSON.parse(complete)
    expect(decoded.page_context.generation).toEqual(current.generation)
    expect(decoded.page_context.coverage.omitted).toEqual(current.coverage.omitted)
  }
)

describe('historical disclosure receipt propagation', () => {
  it('retains only receipts for historical records actually delivered in the canonical summary window', async () => {
    const ref = `knowledge_record:${NORA}`
    const receipt = {record_ref: ref, record_revision: 'record-v1', graph_revision: 'graph-v1'}
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, {retrieval: {searchHistorical: async () => ({
      records: [{ref, record_type: 'email_summary', title: 'Synthetic history', summary_short: 'Stored assertion.',
        stand: 'Stand unknown', links: [], evidence: [], primary_entity_type: 'email_message', primary_entity_id: INITIATIVE}],
      total: 1, revision: 'page-v1', disclosureReceipts: [receipt, {record_ref: `knowledge_record:${PROJECTION}`, record_revision: 'unserved', graph_revision: 'unserved'}],
    })}})
    const result = await adapter.read(request({readMode: 'search', objectType: undefined, recordRef: undefined, question: 'Original question.'}))
    expect(result.records).toHaveLength(1)
    expect((result.meta as unknown as Record<string, unknown>).disclosure_receipts).toEqual([receipt])
    expect(result.meta.source_refs).toEqual([ref])
    expect(result.records[0]).not.toHaveProperty('disclosure_receipt')
  })
})

describe('historical summary default page', () => {
  it('keeps every match behind signed continuation, preserves explicit counts and old offsets, and refuses changed source scope', async () => {
    const history = Array.from({ length: 45 }, (_, index) => ({
      ref: `knowledge_record:80000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      record_type: 'email_summary', title: `Stored record ${index}`,
      summary_short: `Stored fact ${index}.`, stand: 'Stand 2026-03-10',
      links: [], evidence: [],
    }))
    let revision = 'authorized-source-v1'
    const calls: Array<{ offset?: number; limit?: number }> = []
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { retrieval: {
      searchHistorical: async (input) => {
        calls.push({ offset: input.offset, limit: input.limit })
        return { records: history.slice(input.offset ?? 0, (input.offset ?? 0) + (input.limit ?? history.length)),
          total: history.length, revision }
      },
    } })
    const search = (overrides: Partial<KnowledgeWorkspaceReadInput> = {}) => request({
      readMode: 'search', objectType: undefined, recordRef: undefined,
      question: 'What is in the older store?', requestedCount: undefined, ...overrides,
    })

    const seen: string[] = []
    let cursor: string | undefined
    for (const expected of [20, 20, 5]) {
      const result = await adapter.read(search({ cursor }))
      expect(result.records).toHaveLength(expected)
      expect(result.meta.coverage.examined_count).toBe(history.length - seen.length)
      expect(result.meta.coverage.has_more).toBe(seen.length + expected < history.length)
      expect(result.meta.limitations.join(' ')).toContain('matching records remain')
      seen.push(...result.meta.source_refs)
      cursor = result.meta.continuation.token ?? undefined
      if (expected === 20) expect(cursor).toBeTruthy()
      else expect(cursor).toBeUndefined()
    }
    expect(seen).toEqual(history.map((record) => record.ref))
    expect(calls.map((call) => call.limit)).toEqual([20, 20, 20])
    expect(calls.map((call) => call.offset)).toEqual([0, 20, 40])

    const explicit = await adapter.read(search({ requestedCount: 7 }))
    expect(explicit.records).toHaveLength(7)
    expect(calls.at(-1)).toEqual({ offset: 0, limit: 7 })

    // This is the same signed shape/binding an older unbounded window used at offset 27.
    const olderCursor = encodeReadOffsetCursor({
      scope: { tenantId: TENANT, actorId: USER }, adapter: 'knowledge',
      shape: 'knowledge.historical_search',
      binding: readCursorBinding({ query: 'What is in the older store?', subject: undefined,
        count: null, projection: 'historical-summary.v3' }),
      revision, position: { offset: 27, character: 0 },
    })
    const resumed = await adapter.read(search({ cursor: olderCursor }))
    expect(resumed.records).toHaveLength(18)
    expect(resumed.meta.source_refs).toEqual(history.slice(27).map((record) => record.ref))
    expect(calls.at(-1)).toEqual({ offset: 27, limit: 20 })

    const first = await adapter.read(search())
    revision = 'authorized-source-v2'
    await expect(adapter.read(search({ cursor: first.meta.continuation.token! }))).rejects.toMatchObject({
      code: 'stale_cursor',
    })
  })
})

describe('records that only point at their source mail (item 0.9)', () => {
  it('orders the model to open the listed source mail, whatever the question wording', async () => {
    const MAIL = 'email_message:3ad3e322-689b-4982-90c4-0b4687db4e0f'
    const summary = { ref: 'knowledge_record:80000000-0000-4000-8000-000000000001', record_type: 'email_summary',
      title: 'Synthetic tool access', summary_short: 'Access data are in the source mail.', stand: 'Stand 2026-03-10',
      links: [], evidence: [],
      source_mail_references: [{ source_ref: MAIL, sent_at: '2026-09-05T10:00:00Z', subject: 'Synthetic subject' }] }
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, {
      retrieval: { searchHistorical: async () => ({ records: [summary], total: 1, revision: 'r1' }) },
    })
    for (const question of ['Welche Zugangsdaten kennst du für Brevo?', 'Wie komme ich bei Brevo rein?']) {
      const result = await adapter.read(request({ readMode: 'search', objectType: undefined, recordRef: undefined, question }))
      expect(result.records[0]).toMatchObject({ source_mail_references: [{ domain: 'email', read_mode: 'detail', record_ref: MAIL }] })
      const text = result.meta.limitations.join(' ')
      expect(text).toContain('MANDATORY')
      expect(text).toContain('Open that source mail')
    }
  })
})

describe('historical common-term access', () => {
  it('keeps common-only matches reachable through the existing authenticated reader even when the reduced page is empty', async () => {
    const calls: string[] = []
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, {
      retrieval: { searchHistorical: async input => {
        calls.push(input.query)
        return input.query === 'common frequent' ? {
          records: [{ ref: `knowledge_record:${NORA}`, title: 'Common-only original match',
            summary_short: 'An original match remains readable.', links: [], evidence: [] }],
          total: 1, revision: 'broad-v1',
        } : { records: [], total: 0, revision: 'narrow-v1',
          termReduction: { retained: ['orchid'], omitted: ['common', 'frequent'] } }
      } },
    })
    const input = request({ readMode: 'search', objectType: undefined, recordRef: undefined,
      question: 'common frequent orchid', requestedCount: 2 })
    const reduced = await adapter.read(input)
    expect(reduced.records).toEqual([])
    expect(reduced.meta.coverage.predicate_exhausted).toBe(false)
    expect(reduced.meta.coverage.negative_claims_allowed).toBe(false)
    const reduction = (reduced.meta as typeof reduced.meta & { historical_term_reduction: {
      original_question_complete: boolean; broader_search: { question: string; knowledge_cursor: string; count: number }
    } }).historical_term_reduction
    expect(reduction.original_question_complete).toBe(false)
    expect(reduction.broader_search.question).toBe('common frequent')
    expect(reduction.broader_search.count).toBe(2)
    const resumed = await adapter.read({ ...input, question: reduction.broader_search.question,
      cursor: reduction.broader_search.knowledge_cursor })
    expect(resumed.records).toHaveLength(1)
    expect(calls).toEqual(['common frequent orchid', 'common frequent'])
    await expect(adapter.read({ ...input, question: 'tampered',
      cursor: reduction.broader_search.knowledge_cursor })).rejects.toThrow()
    await expect(adapter.read({ ...input, userId: NORA, question: reduction.broader_search.question,
      cursor: reduction.broader_search.knowledge_cursor })).rejects.toThrow()
    expect(calls).toHaveLength(2)
    const wire = await expectCompleteBrokerWire(reduced)
    expect(wire.read_adapter_meta.historical_term_reduction).toEqual(reduction)
  })
})

describe('original source candidate metadata transport', () => {
  function fixture(candidateCount: number, assertionCount = 0, objectType: 'company' | 'contact' = 'company') {
    const page = {
      records: Array.from({ length: assertionCount }, (_, index) => ({
        ref: `atomic_unit:70000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        section: 'questions', unit_type: 'open_question', label_key: 'chat.open_question',
        value: { type: 'string', value: 'What is known?' }, sources: [],
      })),
      revision: 'current-authorized-source-revision', examinedCount: assertionCount, omittedCount: 0,
      participation: { considered: candidateCount, without_units: candidateCount, unresolved: 0 },
      originalSourceCandidates: Array.from({ length: candidateCount }, (_, index) => {
        const ref = `email_thread:60000000-0000-4000-8000-${String(index).padStart(12, '0')}`
        return { ref, domain: 'email' as const, read_mode: 'thread' as const, thread_ref: ref, subject: `Synthetic topic ${index}` }
      }),
    }
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async () => page } })
    const request: KnowledgeWorkspaceReadInput = { domain: 'knowledge', readMode: 'object',
      tenantId: TENANT, userId: USER, objectType, recordRef: `${objectType === 'contact' ? 'person' : 'company'}:${NORA}`,
      answerContract: 'explain', count: 20, ...(objectType === 'contact' ? { section: 'recent_changes' as const } : {}) }
    return { page, adapter, request }
  }
  it.each(['company', 'contact'] as const)('delivers %s selectors as metadata without changing the assertion list or source refs', async objectType => {
    const { page, adapter, request } = fixture(2, 2, objectType)
    const read = { ...request, count: 1, requestedCount: 1 }
    const first = await adapter.read(read)
    const metadata = (first.meta as any).original_source_candidates
    expect(metadata.candidates).toEqual(page.originalSourceCandidates)
    expect(metadata.returned_count).toBe(2)
    expect(metadata.has_more).toBe(false)
    expect(first.records).toHaveLength(1)
    expect(first.meta.source_refs).toEqual([])
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.coverage.returned_count).toBe(1)
    const second = await adapter.read({ ...read, cursor: first.meta.continuation.token! })
    expect(second.records[0]!.ref).toBe(page.records[1]!.ref)
    expect(second.meta.coverage.has_more).toBe(false)
    const detail = await adapter.read({ ...read, cursor: metadata.full_record_cursor })
    expect(detail.records[0]!.kind).toBe('original_source_candidates')
    expect(detail.records[0]!.candidates).toEqual(page.originalSourceCandidates)
    expect(detail.meta.source_refs).toEqual([])
    expect(detail.meta.coverage.negative_claims_allowed).toBe(false)
    expect(detail.meta.limitations.join(' ')).toContain('do not belong to the assertion list')
    await expectCompleteBrokerWire(first)
    await expectCompleteBrokerWire(detail)
  })
  it('keeps all contact discovery topics visible by shrinking a large assertion window and continuing both lists', async () => {
    const { page, adapter, request } = fixture(139, 100, 'contact')
    const first = await adapter.read(request)
    expect(first.records.length).toBeGreaterThan(0)
    expect(first.records.length).toBeLessThan(page.records.length)
    expect((first.meta as any).original_source_candidates.candidates).toEqual(page.originalSourceCandidates)
    expect((first.meta as any).original_source_candidates.has_more).toBe(false)
    const seen = [...first.records.map(record => record.ref)]
    let cursor = first.meta.continuation.token
    await expectCompleteBrokerWire(first)
    while (cursor) {
      const next = await adapter.read({ ...request, cursor })
      expect((next.meta as any).original_source_candidates.candidates).toEqual(page.originalSourceCandidates)
      seen.push(...next.records.map(record => record.ref))
      cursor = next.meta.continuation.token
      await expectCompleteBrokerWire(next)
    }
    expect(seen).toEqual(page.records.map(record => record.ref))
    const detail = await adapter.read({ ...request, cursor: (first.meta as any).original_source_candidates.full_record_cursor })
    expect(detail.records[0]!.candidates).toEqual(page.originalSourceCandidates)
    expect(detail.meta.continuation.token).toBeNull()
    expect(detail.meta.source_refs).toEqual([])
    await expectCompleteBrokerWire(detail)
  })
  it('delivers metadata alone at the byte boundary then resumes the same assertion through signed state', async () => {
    const { page, adapter, request } = fixture(1, 1, 'contact')
    let first: ReadAdapterResult<Record<string, unknown>> | undefined
    let low = 0, high = KNOWLEDGE_TOOL_RESULT_BYTE_CONTRACT
    while (low <= high) {
      const length = Math.floor((low + high) / 2)
      page.originalSourceCandidates[0]!.subject = 'x'.repeat(length)
      const candidate = await adapter.read(request)
      if (!(candidate.meta as any).original_source_candidates.candidates) high = length - 1
      else if (candidate.records.length) low = length + 1
      else { first = candidate; break }
    }
    expect(first).toBeDefined()
    expect((first!.meta as any).original_source_candidates.candidates).toEqual(page.originalSourceCandidates)
    expect(first!.meta.coverage.has_more).toBe(true)
    expect(first!.meta.answerability.executed_shape).toBe('knowledge.object_page')
    expect(first!.meta.source_refs).toEqual([])
    const cursor = first!.meta.continuation.token!
    const payload = JSON.parse(Buffer.from(cursor.split('.')[1]!, 'base64url').toString())
    expect(payload.s).toBe('knowledge.atomic_assertions')
    expect(payload.p).toEqual({ o: 0, c: 0 })
    await expectCompleteBrokerWire(first!)
    const second = await adapter.read({ ...request, cursor })
    expect(second.records.map(record => record.ref)).toEqual(page.records.map(record => record.ref))
    expect(second.meta.answerability.executed_shape).toBe('knowledge.object_page')
    expect(second.meta.coverage.has_more).toBe(false)
    expect(second.meta.continuation.token).toBeNull()
    await expectCompleteBrokerWire(second)
    await expect(adapter.read({ ...request, cursor, userId: INITIATIVE })).rejects.toBeInstanceOf(ReadCursorStaleError)
    page.revision = 'changed-source'
    await expect(adapter.read({ ...request, cursor })).rejects.toBeInstanceOf(ReadCursorStaleError)
  })
  it('recovers all oversized metadata through existing full-record fragments at reserved offset zero', async () => {
    const { page, adapter, request } = fixture(1400, 0, 'contact')
    const first = await adapter.read(request)
    const metadata = (first.meta as any).original_source_candidates
    expect(first.records).toEqual([])
    expect(first.meta.coverage.returned_count).toBe(0)
    expect(first.meta.coverage.has_more).toBe(false)
    expect(first.meta.continuation.token).toBeNull()
    expect(metadata.total_count).toBe(1400)
    expect(metadata.returned_count).toBe(0)
    expect(metadata.has_more).toBe(true)
    expect(metadata.candidates).toBeUndefined()
    await expectCompleteBrokerWire(first)
    let cursor = metadata.full_record_cursor as string | null, text = '', fragments = 0
    while (cursor) {
      const result = await adapter.read({ ...request, cursor })
      const fragment = result.records[0]!.content_fragment as { text: string; offset: number; offset_unit: string }
      expect(fragment.offset).toBe(Array.from(text).length)
      expect(fragment.offset_unit).toBe('unicode_code_point')
      text += fragment.text
      expect(result.meta.source_refs).toEqual([])
      await expectCompleteBrokerWire(result)
      cursor = result.meta.continuation.token
      expect(++fragments).toBeLessThan(50)
    }
    expect(fragments).toBeGreaterThan(1)
    expect(JSON.parse(text).candidates).toEqual(page.originalSourceCandidates)
    expect(JSON.parse(text).kind).toBe('original_source_candidates')
  })
  it('invalidates metadata after source mutation or revocation before serving old selectors', async () => {
    const { page, adapter, request } = fixture(2)
    const first = await adapter.read(request)
    const cursor = (first.meta as any).original_source_candidates.full_record_cursor as string
    page.revision = 'changed-native-source-version'
    await expect(adapter.read({ ...request, cursor })).rejects.toBeInstanceOf(ReadCursorStaleError)
    page.revision = 'revoked-mailbox-or-no-ai-policy'
    page.originalSourceCandidates = []
    await expect(adapter.read({ ...request, cursor })).rejects.toBeInstanceOf(ReadCursorStaleError)
    const fresh = await adapter.read(request)
    expect((fresh.meta as any).original_source_candidates).toBeUndefined()
    expect(fresh.meta.source_refs).toEqual([])
  })
  it('binds metadata cursors to the actor, request and signature', async () => {
    const { adapter, request } = fixture(2)
    const first = await adapter.read(request)
    const cursor = (first.meta as any).original_source_candidates.full_record_cursor as string
    await expect(adapter.read({ ...request, cursor, userId: INITIATIVE })).rejects.toBeInstanceOf(ReadCursorStaleError)
    await expect(adapter.read({ ...request, cursor, question: 'A changed question' })).rejects.toBeInstanceOf(ReadCursorStaleError)
    const parts = cursor.split('.')
    parts[1] = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()),
      p: { o: 1, c: 0 } })).toString('base64url')
    await expect(adapter.read({ ...request, cursor: parts.join('.') })).rejects.toBeInstanceOf(ReadCursorStaleError)
  })
})


describe('historical company name resolution', () => {
  it('uses the canonical company resolver and preserves tenant/actor on historical reads', async () => {
    const calls: unknown[] = []
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, {
      companies: { list: async input => {
        calls.push(input)
        return { companies: [{ ref: `company:${INITIATIVE}`, name: 'LINZ AG' }],
          coverage: { examined_count: 1, predicate_exhausted: true }, limitations: [] } as never
      } },
      retrieval: { searchHistorical: async input => {
        calls.push(input)
        return { records: [], total: 0, revision: 'company-history-v1' }
      } },
    })
    await adapter.read(request({ readMode: 'search', objectType: 'company', name: 'LINZ AG', recordRef: undefined }))
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ tenantId: TENANT, userId: USER, name: 'LINZ AG' })
    expect(calls[1]).toMatchObject({ tenantId: TENANT, userId: USER,
      subject: { entityType: 'company', entityId: INITIATIVE } })
  })

  it('does not search ambiguous company identities or accept company names without the resolver', async () => {
    let searched = false
    const options = { retrieval: { searchHistorical: async () => {
      searched = true
      return { records: [], total: 0, revision: 'unused' }
    } } }
    const input = request({ readMode: 'search', objectType: 'company', name: 'LINZ AG', recordRef: undefined })
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { ...options,
      companies: { list: async () => ({ companies: [{ ref: `company:${INITIATIVE}`, name: 'LINZ AG' }],
        coverage: { examined_count: 2, predicate_exhausted: true }, limitations: [] }) as never },
    })
    const ambiguous = await adapter.read(input)
    expect(ambiguous.meta.answerability.resolution?.outcome).toBe('ambiguous')
    expect(ambiguous.meta.limitations.join(' ')).toContain('no company was chosen')
    expect(searched).toBe(false)
    await expect(new KnowledgeReadAdapter({} as never, {} as never, options).read(input))
      .rejects.toMatchObject({ code: 'invalid_request' })
    await expect(adapter.read({ ...input, objectType: 'initiative' })).rejects.toMatchObject({ code: 'invalid_request' })
    expect(searched).toBe(false)
  })
})

describe('current free-query search and separate historical access', () => {
  it('projects one proven origin per admitted assertion in the list, on later pages and in detail', async () => {
    const original = { source_ref: 'email_message:original', source_state: 'available', role: 'supporting' }
    const inactive = { ...original, source_ref: 'email_message:inactive', source_state: 'no_longer_available' }
    const fixtures = [
      { origin: 'said by you', assertion: { authority_class: 'user_explicit', sources: [original] } },
      { origin: 'SARA concluded', assertion: { label_key: 'sara.chat_note', authority_class: 'model_inferred', sources: [original] } },
      { origin: 'from source', assertion: { authority_class: 'source_explicit', support_state: 'supported', sources: [original] } },
      { origin: 'origin unknown', assertion: { authority_class: 'unknown', sources: [original] } },
      { origin: 'origin unknown', assertion: { authority_class: 'source_explicit',
        sources: [{ ...original, role: 'contextual' }] } },
      { origin: 'SARA concluded', assertion: { label_key: 'chat.source_fact', authority_class: 'source_explicit',
        qualifiers: { schema_id: 'statement.v1', fields: { speaker: 'sara' } }, sources: [original] } },
      { origin: 'from source', assertion: { authority_class: 'source_explicit', support_state: 'contradicted',
        contested: true, source_state: 'inactive', sources: [inactive] } },
      { origin: 'said by you', assertion: { authority_class: 'user_confirmed', sources: [original] } },
    ]
    const records = fixtures.map(({ assertion }, index) => ({ ref: `atomic_unit:origin-${index}`, ...assertion }))
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async () => ({
      records, revision: 'origin-fixtures', examinedCount: records.length + 1, omittedCount: 1,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }) } })
    const input = request({ readMode: 'search', objectType: undefined, recordRef: undefined,
      question: 'Stored origins', requestedCount: 1 })

    let cursor: string | undefined
    for (const [index, fixture] of fixtures.entries()) {
      const page = await adapter.read({ ...input, cursor })
      const record = records[index]!
      const row = page.records[0]!
      const table = (page.meta as typeof page.meta & {
        atomic_window: { sources: Record<string, unknown>; full_record_cursor_prefix: string }
      }).atomic_window
      expect(page.records.map(candidate => candidate.ref)).toEqual([record.ref])
      expect(JSON.parse(String(row.assertion_json))).toMatchObject({ origin_label: fixture.origin,
        ...(index === 6 ? { contested: true, support_state: 'contradicted', source_state: 'inactive' } : {}) })
      expect(row.source_refs).toEqual(['S1'])
      expect(table.sources.S1).toMatchObject({ source_ref: record.sources[0]!.source_ref })
      expect(page.meta.source_refs).toEqual([record.sources[0]!.source_ref])

      const detail = await adapter.read({ ...input,
        cursor: table.full_record_cursor_prefix + String(row.full_record_cursor_suffix) })
      expect(detail.records).toEqual([{ ...record, origin_label: fixture.origin }])
      expect(detail.meta.source_refs).toEqual(page.meta.source_refs)
      expect(page.meta.coverage.examined_count).toBe(records.length + 1)
      cursor = page.meta.continuation.token ?? undefined
      expect(Boolean(cursor)).toBe(index < fixtures.length - 1)
    }
  })

  it.each([false, true])('opens the complete version history from the middle record_ref (%s withheld)', async withheld => {
    const refs = [1, 2, 3].map(index => `atomic_unit:70000000-0000-4000-8000-00000000000${index}`)
    const sources = ['original', 'middle', 'latest'].map(name => ({ source_ref: `chat_message:${name}` }))
    const history = refs.map((ref, index) => withheld && index === 0 ? { status: 'withheld' } : {
      ref, status: index === 2 ? 'active' : 'superseded', value: `TEST version ${index + 1}`,
      observed_at: `2026-12-0${index + 1}T10:00:00Z`, lifecycle_transition_type: index === 2 ? 'activated' : 'user_correct',
      sources: [sources[index]],
    })
    const record = {
      ...history[1], history, history_stage_count: 3, withheld_stage_count: withheld ? 1 : 0,
      source_state: 'active', current: { ref: refs[2], value: 'TEST version 3', sources: [sources[2]], hops: 1 },
    }
    const readUnitVersions = vi.fn(async () => ({
      records: [record], revision: 'three-version-chain', examinedCount: 3, omittedCount: withheld ? 1 : 0,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }))
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, {
      atomic: { read: async () => { throw new Error('Expected the version reader') }, readUnitVersions },
    })

    const result = await adapter.read(request({ recordRef: refs[1], objectType: undefined }))
    expect(readUnitVersions).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, userId: USER, unitRefs: [refs[1]], includeHistory: true,
    }))
    expect(result.records).toMatchObject([record])
    expect(result.meta.source_refs).toContain(sources[2]!.source_ref)
    expect(result.meta.source_refs.includes(sources[0]!.source_ref)).toBe(!withheld)
    expect(result.meta.coverage).toMatchObject({ examined_count: 3, predicate_exhausted: !withheld })
    expect(result.meta.limitations.join(' ')).toContain('no unique readable current value')
  })

  it('marks development ledger assertions and preserves their source refs in search and object reads', async () => {
    const development = ['dev.rule', 'dev.issue'].map((label_key, index) => ({
      ref: `atomic_unit:development-${index}`,
      label_key,
      status: 'active',
      sources: [{ source_ref: `dev_ledger_event:event-${index}`, role: 'supporting' }],
    }))
    const ordinary = {
      ref: 'atomic_unit:ordinary', label_key: 'sara.chat_note', value: { type: 'string', value: 'Mentions dev.rule' },
      sources: [{ source_ref: 'chat_message:original' }],
    }
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async input => {
      const records = input.category === 'dev' ? development : [ordinary]
      return { records, revision: 'development-provenance-v1', examinedCount: records.length, omittedCount: 0,
        participation: { considered: 0, without_units: 0, unresolved: 0 } }
    } } })
    const notice = 'Development ledger records describe what was decided or observed at their recorded time. Verify current operation before presenting it as current.'
    const search = request({ readMode: 'search', objectType: undefined, recordRef: undefined,
      question: 'Recorded evidence', category: 'dev', requestedCount: 1 })
    const object = request({ objectType: undefined, recordRef: 'dev_card:1.98', category: 'dev', requestedCount: 1 })
    const first = await adapter.read(search)
    expect(first.meta.continuation.token).toBeTruthy()
    const next = await adapter.read({ ...search, cursor: first.meta.continuation.token! })
    const objectPage = await adapter.read(object)
    for (const [result, record] of [[first, development[0]!], [next, development[1]!], [objectPage, development[1]!]] as const) {
      expect(result.records[0]).toMatchObject({ ref: record.ref, source_refs: ['S1'] })
      expect(JSON.parse(String(result.records[0]?.assertion_json))).toMatchObject({
        label_key: record.label_key, knowledge_scope: 'development',
      })
      expect(result.meta).toMatchObject({ atomic_window: { sources: { S1: { source_ref: record.sources[0]!.source_ref } } } })
      expect(result.meta.limitations.filter(line => line === notice)).toEqual([notice])
    }
    const { full_record_cursor_prefix } = (objectPage.meta as typeof objectPage.meta & {
      atomic_window: { full_record_cursor_prefix: string }
    }).atomic_window
    const detail = await adapter.read({ ...object,
      cursor: full_record_cursor_prefix + String(objectPage.records[0]?.full_record_cursor_suffix) })
    expect(detail.records).toEqual([{ ...development[1], knowledge_scope: 'development', origin_label: 'origin unknown' }])
    expect(detail.meta.limitations.filter(line => line === notice)).toEqual([notice])

    const ordinaryPage = await adapter.read({ ...search, category: undefined })
    expect(ordinaryPage.records.map(record => record.ref)).toEqual([ordinary.ref])
    expect(JSON.parse(String(ordinaryPage.records[0]?.assertion_json))).not.toHaveProperty('knowledge_scope')
    expect(ordinaryPage.meta.limitations).not.toContain(notice)
  })

  it('orders current development card records by rank and counts all records across pages', async () => {
    const records = [
      { id: 'other-status', label: 'dev.card_state', status: 'retracted' },
      { id: 'unknown-label', label: 'test.other' },
      { id: 'disturbance', label: 'dev.finding', kind: 'stoerung' },
      { id: 'superseded', label: 'dev.decision', status: 'superseded' },
      { id: 'finding', label: 'dev.finding', kind: 'befund' },
      { id: 'finding-without-kind', label: 'dev.finding' },
      { id: 'rule', label: 'dev.rule' },
      { id: 'issue', label: 'dev.issue' },
      { id: 'first-decision', label: 'dev.decision' },
      { id: 'second-decision', label: 'dev.decision' },
      { id: 'acceptance-state', label: 'dev.card_state' },
    ].map(({ id, label, kind, status = 'active' }) => ({
      ref: `atomic_unit:${id}`, label_key: label, status,
      ...(kind === undefined ? {} : { qualifiers: { fields: { kind } } }),
      sources: [{ source_ref: `dev_ledger_event:${id}`, role: 'supporting' }],
    }))
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async () => ({
      records, revision: 'development-card-fixture', examinedCount: records.length, omittedCount: 0,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }) } })
    const input = request({
      category: 'dev', objectType: undefined, recordRef: 'dev_card:21.42', requestedCount: 4,
    })
    const first = await adapter.read(input)
    const middle = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    const last = await adapter.read({ ...input, cursor: middle.meta.continuation.token! })
    expect([first, middle, last].map(result => result.records.map(record => record.ref))).toEqual([
      ['acceptance-state', 'first-decision', 'second-decision', 'issue'],
      ['rule', 'finding', 'finding-without-kind', 'disturbance'],
      ['unknown-label', 'superseded', 'other-status'],
    ].map(ids => ids.map(id => `atomic_unit:${id}`)))
    for (const result of [first, middle, last]) {
      const { composition, total } = result.meta as typeof result.meta & {
        composition: Record<string, number>; total: number
      }
      expect(composition).toEqual({
        'dev.card_state': 2, 'dev.decision': 3, 'dev.issue': 1, 'dev.rule': 1,
        'dev.finding/befund': 1, 'dev.finding': 1, 'dev.finding/stoerung': 1, 'test.other': 1,
      })
      expect(Object.values(composition).reduce((sum, count) => sum + count, 0)).toBe(total)
      expect(result.meta.limitations).toContain('Card entries are ordered: acceptance state, decisions, open issues, rules, other findings, then disturbance reports (kind stoerung). composition counts admitted records by label and kind. Continue for an open claim or a requested inventory.')
    }
    expect(last.meta.coverage.has_more).toBe(false)
  })

  it('S-20 discloses the stored-token filter and preserves every selected record across bound pages', async () => {
    let revision = 'filtered-v1'
    const failures = { incomplete_assertion: 1, unavailable_required_reference: 0,
      source_policy_or_lineage: 1, incomplete_conflict: 0 }
    const records = Array.from({ length: 5 }, (_, index) => ({ ref: `atomic_unit:filtered-${index}`,
      value: { type: 'string', value: `Pipedrive fact ${index}` }, sources: [] }))
    const adapter = new KnowledgeReadAdapter({ read: async () => { throw new Error('No wiki read') } },
      { list: async () => { throw new Error('No contact read') } }, { atomic: { read: async () => ({
        records, revision, examinedCount: 94, omittedCount: 2,
        sourceState: { served: 'active' as const, inactive_total: 44, inactive_matching: 0 },
        participation: { considered: 0, without_units: 0, unresolved: 0 },
        textFilter: { text: 'Pipedrive', directMatchCount: 3, linkedEvidenceCount: 1,
          contestedContextCount: 1, excludedCount: 43, unassessedCount: 0,
          preTextAdmissionFailuresByReason: failures },
      }) } })
    const input = request({ readMode: 'search', recordRef: undefined, objectType: undefined,
      question: 'Pipedrive', requestedCount: 2 })
    const first = await adapter.read(input)
    expect(first.meta).toMatchObject({
      source_state: {
        inactive_total: 44, inactive_total_population: expect.stringContaining('before the final literal text filter'),
        inactive_matching: 0, inactive_matching_population: expect.stringContaining('match all query tokens as full lexemes or literal parts'),
        read: { source_state: 'inactive' },
      },
      predicate_facts: { executed: { text_filter: { text: 'Pipedrive',
        predicate: 'all_simple_tokens_or_literal_parts', inspected_scope: 'admitted_stored_knowledge' } } },
      text_filter: { text: 'Pipedrive', predicate: 'all_simple_tokens_or_literal_parts',
        inspected_fields: ['label_key', 'value', 'qualifiers'],
        direct_match_count: 3, linked_evidence_count: 1, contested_context_count: 1,
        excluded_nonmatch_count: 43, selected_count: 5, returned_count: 2, remaining_count: 3,
        pre_text_admission_failure_count: 2, pre_text_admission_failures_by_reason: failures,
        pre_text_admission_failure_population: expect.stringContaining('Their match status is unknown.') },
    })
    expect(first.meta.limitations).toEqual(expect.arrayContaining([expect.stringContaining(
      'Source admission failed before the final text filter for 2 candidates whose match status is unknown, and of 44 distinct inactive units admitted before that filter, 0 matched the query.',
    )]))
    expect(first.meta.coverage.negative_claims_allowed).toBe(false)
    const seen = first.records.map(record => record.ref)
    let cursor = first.meta.continuation.token
    while (cursor) {
      const page = await adapter.read({ ...input, cursor })
      seen.push(...page.records.map(record => record.ref))
      cursor = page.meta.continuation.token
    }
    expect(seen).toEqual(records.map(record => record.ref))
    await expect(adapter.read({ ...input, question: 'Falken', cursor: first.meta.continuation.token! })).rejects.toThrow()
    revision = 'filtered-v2'
    await expect(adapter.read({ ...input, cursor: first.meta.continuation.token! })).rejects.toThrow()
  })
  it.each([0, 1])('discloses a skipped inactive census even with %s inactive matches', async inactiveMatching => {
    const activeRecord = { ref: 'atomic_unit:active', sources: [], source_state: 'active' }
    const inactiveRecord = { ref: 'atomic_unit:inactive', sources: [], source_state: 'inactive' }
    const read = vi.fn(async ({ sourceState }: { sourceState?: string }) => ({
      records: sourceState === 'inactive' ? (inactiveMatching ? [inactiveRecord] : []) : [activeRecord],
      revision: 'active-census', examinedCount: 45, omittedCount: 0,
      sourceState: sourceState === 'inactive'
        ? { served: 'inactive' as const, inactive_total: 44, inactive_matching: inactiveMatching }
        : { served: 'active' as const, inactive_total: null, inactive_total_status: 'not_computed' as const,
          inactive_matching: inactiveMatching },
      textFilter: { text: 'Brevo', directMatchCount: sourceState === 'inactive' ? inactiveMatching : 1,
        linkedEvidenceCount: 0, contestedContextCount: 0, excludedCount: 0, unassessedCount: 0,
        preTextAdmissionFailuresByReason: { incomplete_assertion: 0, unavailable_required_reference: 0,
          source_policy_or_lineage: 0, incomplete_conflict: 0 } },
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }))
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read } })
    const input = request({ readMode: 'search', objectType: undefined, recordRef: undefined, question: 'Brevo' })
    const result = await adapter.read(input)
    expect(result.meta).toMatchObject({
      source_state: {
        served: 'active', inactive_total: null, inactive_total_status: 'not_computed',
        inactive_matching: inactiveMatching, read: { source_state: 'inactive' },
        inactive_total_population: 'Not computed for this read because active matches were found; read with source_state="inactive" to compute it.',
      },
    })
    expect(result.meta.limitations).toEqual(expect.arrayContaining([expect.stringContaining(
      `Source admission failed before the final text filter for 0 candidates whose match status is unknown; the number of inactive units admitted before that filter was not computed because active matches were found; ${inactiveMatching} admitted inactive units matched the query. Repeat the same read with source_state="inactive" to read and count inactive units.`,
    )]))
    expect(result.records.map(record => record.ref)).toEqual([activeRecord.ref])
    const counted = await adapter.read({ ...input, sourceState: 'inactive' })
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ sourceState: 'inactive', question: 'Brevo' }))
    expect(counted.meta).toMatchObject({ source_state: { served: 'inactive', inactive_total: 44 } })
    expect(counted.meta).not.toHaveProperty('source_state.inactive_total_status')
    expect(counted.records.map(record => record.ref)).toEqual(inactiveMatching ? [inactiveRecord.ref] : [])
  })
  it('S-20 returns an empty answer with a reason and discloses text that could not be assessed', async () => {
    const adapter = new KnowledgeReadAdapter({ read: async () => { throw new Error('No wiki read') } },
      { list: async () => { throw new Error('No contact read') } }, { atomic: { read: async () => ({
        records: [], revision: 'empty-filter-v1', examinedCount: 50, omittedCount: 2,
        participation: { considered: 0, without_units: 0, unresolved: 0 },
        textFilter: { text: 'absentword', directMatchCount: 0, linkedEvidenceCount: 0,
          contestedContextCount: 0, excludedCount: 49, unassessedCount: 1, reason: 'NO_ADMITTED_TEXT_MATCH' as const,
          preTextAdmissionFailuresByReason: { incomplete_assertion: 2, unavailable_required_reference: 0,
            source_policy_or_lineage: 0, incomplete_conflict: 0 } },
      }) } })
    const page = await adapter.read(request({ readMode: 'search', recordRef: undefined, objectType: undefined,
      question: 'absentword' }))
    expect(page.records).toEqual([])
    expect(page.meta).toMatchObject({ text_filter: { reason: 'NO_ADMITTED_TEXT_MATCH',
      direct_match_count: 0, text_unassessed_count: 1, pre_text_admission_failure_count: 2,
      pre_text_admission_failures_by_reason: { incomplete_assertion: 2, unavailable_required_reference: 0,
        source_policy_or_lineage: 0, incomplete_conflict: 0 } } })
    const scope = page.meta.limitations.find(line => line.startsWith('Report zero assessed matches'))
    expect(scope).toContain('"absentword" in admitted stored labels, values and qualifiers')
    expect(scope).toContain('examined count of 50 describes candidates considered')
    expect(scope).toContain('2 candidates failed source admission and have unknown match status')
    expect(scope).toContain('text was unassessed for 1 admitted encrypted retired units')
    expect(scope).toContain('Original sources outside this read remain unchecked.')
    expect(page.meta.coverage.negative_claims_allowed).toBe(false)
    expect(page.meta.continuation.token).toBeNull()
    expect(mailIndexCoverageModelFacts({ tool: 'workspace_read', request: { domain: 'knowledge' },
      result: { records: page.records, read_adapter_meta: page.meta }, success: true })).toBeNull()
  })
  it('5.62 forwards the server-only open-work chat scope, discloses exclusions and binds assertion continuations to it', async () => {
    const calls: unknown[] = []
    const threadId = '55555555-5555-4555-8555-555555555555'
    const adapter = new KnowledgeReadAdapter({ read: async () => { throw new Error('No wiki read') } },
      { list: async () => { throw new Error('No contact read') } }, { atomic: { read: async input => {
        calls.push(input)
        return { records: [0, 1].map(index => ({ ref: `atomic_unit:test-${index}`,
          subject_ref: `chat_thread:${threadId}`, value: { type: 'string', value: `Fact ${index}` }, sources: [] })),
          revision: 'scoped-v1', examinedCount: 4, omittedCount: 0, excludedChatNoteCount: 2,
          participation: { considered: 0, without_units: 0, unresolved: 0 } }
      } } })
    const scoped = request({ readMode: 'search', recordRef: undefined, objectType: undefined,
      question: 'What awaits me?', requestedCount: 1, openWorkChatThreadId: threadId })
    const first = await adapter.read(scoped)
    expect(calls[0]).toMatchObject({ openWorkChatThreadId: threadId })
    expect(first.meta).toMatchObject({ chat_note_scope: { thread_ref: `chat_thread:${threadId}`, excluded_other_thread_count: 2 } })
    expect(first.meta.continuation.token).toBeTruthy()
    const next = await adapter.read({ ...scoped, cursor: first.meta.continuation.token! })
    expect(next.records).toHaveLength(1)
    await expect(adapter.read({ ...scoped, openWorkChatThreadId: undefined, cursor: first.meta.continuation.token! })).rejects.toThrow()
  })
  it('Carries the delivered ordinal through signed, server and detail positions across readers', async () => {
    const input = request({ readMode: 'search', objectType: undefined, recordRef: undefined,
      question: 'saved order', rankQuestion: true, requestedCount: 1 })
    const position = { epoch: TENANT, branch: 'search', group: 'inactive', digest: 'd'.repeat(64),
      rankingIdentity: 'a'.repeat(64), dimensions: 1536, after: 0 } as const
    const calls: unknown[] = []
    let revision = 'first'
    const reader = () => new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async args => {
      const after = args.knowledgePage!.offset
      calls.push(args.knowledgePage?.position)
      return { revision, searchPosition: { ...position, after }, examinedCount: 2, omittedCount: 0,
        rankedWindow: { offset: after, total: 2, searched: 2, withoutVector: 0 },
        sourceState: { served: 'inactive', inactive_matching: 2, inactive_total: null },
        records: [{ ref: 'atomic_unit:' + after, value: 'Fact ' + after, sources: [], source_state: 'inactive' }],
        participation: { considered: 0, without_units: 0, unresolved: 0 } }
    } } })
    const first = await reader().read(input, { kind: 'durable_source_page' })
    const cursor = first.meta.continuation.token!
    const second = await reader().read({ ...input, cursor })
    expect(second.records.map(row => row.ref)).toEqual(['atomic_unit:1'])
    expect(second.meta.continuation.token).toBeNull()
    expect((await reader().read({ ...input, cursor })).records.map(row => row.ref)).toEqual(['atomic_unit:1'])
    await reader().read(input, { kind: 'durable_source_page', resume: first.meta.server_checkpoint! })
    const meta = first.meta as typeof first.meta & { atomic_window: { full_record_cursor_prefix: string } }
    await reader().read({ ...input, cursor: meta.atomic_window.full_record_cursor_prefix + String(first.records[0]!.full_record_cursor_suffix) })
    const next = { ...position, after: 1 }
    expect(calls).toEqual([undefined, next, next, next, position])
    for (const change of [{ userId: NORA }, { question: 'changed' }, { requestedCount: 2 }, { cursor: cursor + 'x' }])
      await expect(reader().read({ ...input, cursor, ...change })).rejects.toBeInstanceOf(ReadCursorStaleError)
    expect(calls).toHaveLength(5)
    revision = 'revoked'
    await expect(reader().read({ ...input, cursor })).rejects.toMatchObject({ reason: 'revision_changed' })
  })

  it('finds thread facts from a free question without CRM identity, pages every current assertion, and retains authenticated historical access', async () => {
    const records=Array.from({length:5},(_,index)=>({ref:`atomic_unit:synthetic-${index}`,
      subject_ref:'chat_thread:55555555-5555-4555-8555-555555555555',
      value:{type:'string',value:`Synthetic fact ${index}`},sources:[{
        source_ref:'chat_message:66666666-6666-4666-8666-666666666666',domain:'chat',
        record_ref:'chat_thread:55555555-5555-4555-8555-555555555555',read_mode:'transcript',answer_contract:'research',title:'Earlier synthetic chat',occurred_at:'2026-10-20T10:00:00Z',
      }]}))
    const currentCalls:unknown[]=[];let historicalCalls=0
    const adapter=new KnowledgeReadAdapter({read:async()=>{throw new Error('Wiki must not run')}},
      {list:async()=>{throw new Error('Free query must not require a CRM identity')}}, {
        atomic:{read:async input=>{currentCalls.push(input);return {records,revision:'current-v1',examinedCount:5,omittedCount:0,
          participation:{considered:0,without_units:0,unresolved:0}}}},
        retrieval:{searchHistorical:async()=>{historicalCalls++;return {records:[],total:0,revision:'history-v1'}}},
      })
    const input=request({readMode:'search',recordRef:undefined,objectType:undefined,question:'Synthetic person Which tool?',requestedCount:2})
    const first=await adapter.read(input)
    expect(first.meta.query_shape).toBe('knowledge.atomic_search')
    expect(first.meta.answerability?.reason_code).not.toBe('unknown_executed_shape')
    expect(first.meta.coverage.negative_claims_allowed).toBe(false)
    expect(historicalCalls).toBe(0)
    expect(currentCalls[0]).toMatchObject({tenantId:TENANT,userId:USER,question:'Synthetic person Which tool?'})
    expect(currentCalls[0]).not.toHaveProperty('objectType')
    const seen=first.records.map(record=>record.ref)
    let cursor=first.meta.continuation.token
    while(cursor){const page=await adapter.read({...input,cursor});seen.push(...page.records.map(record=>record.ref));cursor=page.meta.continuation.token}
    expect(seen).toEqual(records.map(record=>record.ref))
    const meta=first.meta as typeof first.meta & {atomic_window:{sources:Record<string,unknown>;full_record_cursor_prefix:string};historical_search:{knowledge_cursor:string}}
    expect(meta.atomic_window.sources.S1).toMatchObject({domain:'chat',title:'Earlier synthetic chat'})
    const detailCursor=meta.atomic_window.full_record_cursor_prefix+String(first.records[0]?.full_record_cursor_suffix)
    const detail=await adapter.read({...input,cursor:detailCursor})
    expect(detail.records[0]).toEqual({ ...records[0], origin_label: 'origin unknown' })
    // A free query without a name can open history without CRM resolution.
    const free={...input,name:undefined}
    const current=await adapter.read(free)
    const historyCursor=(current.meta as typeof current.meta & {historical_search:{knowledge_cursor:string}}).historical_search.knowledge_cursor
    const history=await adapter.read({...free,cursor:historyCursor})
    expect(history.meta.query_shape).toBe('knowledge.historical_search')
    expect(historicalCalls).toBe(1)
    await expect(adapter.read({...free,userId:NORA,cursor:historyCursor})).rejects.toThrow()
    await expect(adapter.read({...free,question:'Changed query',cursor:historyCursor})).rejects.toThrow()
    expect(historicalCalls).toBe(1)
    await expectCompleteBrokerWire(first)
  })
  it('1.24 retains each assertion quote when lineage and assertions share the same source pointer', async () => {
    const sourceRef='chat_message:66666666-6666-4666-8666-666666666666'
    const records=['First original sentence.','Second original sentence.'].map((quote,index)=>({
      ref:`atomic_unit:quoted-${index}`,value:{type:'string',value:`Summary ${index}`},
      sources:[{source_ref:sourceRef,role:'input'},
        {source_ref:sourceRef,role:'supporting',quote,locator:{type:'structured_field',field_path:['content']}}],
    }))
    const adapter=new KnowledgeReadAdapter({} as never,{} as never,{atomic:{read:async()=>({records,revision:'quotes-v1',
      examinedCount:2,omittedCount:0,participation:{considered:0,without_units:0,unresolved:0}})}})
    const input=request({readMode:'search',recordRef:undefined,objectType:undefined,question:'Synthetic quotes'})
    const result=await adapter.read(input)
    expect(result.records.map(record=>JSON.parse(String(record.assertion_json)).source_quotes)).toEqual([
      [{source_ref:sourceRef,quote:'First original sentence.'}],
      [{source_ref:sourceRef,quote:'Second original sentence.'}],
    ])
    const table=(result.meta as any).atomic_window
    expect(Object.keys(table.sources)).toEqual(['S1'])
    const detail=await adapter.read({...input,cursor:table.full_record_cursor_prefix+result.records[1]!.full_record_cursor_suffix})
    expect(detail.records[0]).toEqual({ ...records[1], origin_label: 'origin unknown' })
    await expectCompleteBrokerWire(result)
  })
  it('keeps all oversized search assertions and the history pointer inside the complete broker wire budget',async()=>{
    const records=Array.from({length:12},(_,index)=>({ref:`atomic_unit:large-${index}`,sources:[],
      value:{type:'string',value:`Synthetic ${index}: ${'ä'.repeat(5000)}`}}))
    const adapter=new KnowledgeReadAdapter({} as never,{} as never,{atomic:{read:async()=>({records,revision:'large',
      examinedCount:12,omittedCount:0,participation:{considered:0,without_units:0,unresolved:0}})}})
    const input=request({readMode:'search',recordRef:undefined,objectType:undefined,question:'Synthetic large'})
    const seen:unknown[]=[];let cursor:string|undefined
    do {
      const result=await adapter.read({...input,cursor})
      expect(result.meta).toHaveProperty('historical_search.knowledge_cursor')
      await expectCompleteBrokerWire(result)
      seen.push(...result.records.map(record=>record.ref));cursor=result.meta.continuation.token??undefined
    }while(cursor)
    expect(seen).toEqual(records.map(record=>record.ref))
  })
  it('keeps an empty current search inconclusive and history reachable',async()=>{
    const adapter=new KnowledgeReadAdapter({} as never,{} as never,{atomic:{read:async()=>({records:[],revision:'empty',
      examinedCount:0,omittedCount:0,participation:{considered:0,without_units:0,unresolved:0}})}})
    const result=await adapter.read(request({readMode:'search',recordRef:undefined,objectType:undefined,question:'Synthetic unknown'}))
    expect(result.records).toEqual([])
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta).toHaveProperty('historical_search.knowledge_cursor')
  })
})


it('reconciles all examined about-me positions across the list and the inactive read', async () => {
  const active = { ref: 'atomic_unit:active', sources: [], source_state: 'active' }
  const notice = { ref: 'atomic_unit:notice', sources: [], source_state: 'active', status: 'retracted' }
  const inactive = { ref: 'atomic_unit:inactive', sources: [], source_state: 'inactive' }
  const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async input => {
    const inactiveRead = input.sourceState === 'inactive'
    return {
      records: inactiveRead ? [inactive] : [active, notice],
      revision: 'own-memory-selection',
      examinedCount: 29,
      omittedCount: 11,
      sourceState: { served: inactiveRead ? 'inactive' : 'active', inactive_matching: 1, inactive_total: 1 },
      aboutMeExclusions: {
        inactiveSourceCount: inactiveRead ? 0 : 1,
        activeSourceCount: inactiveRead ? 1 : 0,
        lifecycleNoticeCount: inactiveRead ? 16 : 15,
        successorContextCount: 0,
      },
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }
  } } })
  const input = request({ readMode: 'about_me', objectType: undefined, recordRef: undefined, requestedCount: 1 })
  const first = await adapter.read(input)
  expect(first.records.map(record => record.ref)).toEqual([active.ref])
  expect(first.meta.coverage.has_more).toBe(true)
  expect(first.meta).toMatchObject({ source_state: { read: { source_state: 'inactive' } } })

  const last = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
  expect(last.records.map(record => record.ref)).toEqual([notice.ref])
  expect(last.meta.coverage).toMatchObject({ examined_count: 29, has_more: false, negative_claims_allowed: false })
  expect(last.meta).toMatchObject({ about_me_coverage: {
    examined_count: 29, selected_count: 2, withheld_admission_count: 11,
    excluded_inactive_source_count: 1, excluded_active_source_count: 0, excluded_lifecycle_notice_count: 15,
    excluded_successor_context_count: 0, excluded_other_thread_count: 0,
  } })
  expect(last.meta.limitations.join(' ')).toContain('15 lifecycle notices')

  const additional = await adapter.read({ ...input, sourceState: 'inactive' })
  expect(additional.records.map(record => record.ref)).toEqual([inactive.ref])
  expect(additional.meta).toMatchObject({ about_me_coverage: {
    examined_count: 29, selected_count: 1, withheld_admission_count: 11,
    excluded_inactive_source_count: 0, excluded_active_source_count: 1, excluded_lifecycle_notice_count: 16,
  } })
})

describe('development knowledge plan mirror', () => {
  const mirror: PlanMirrorRecords = {
    card_type_id: '11111111-1111-4111-8111-111111111111',
    step_type_id: '22222222-2222-4222-8222-222222222222',
    cards_by_state: [{ key: 'in_arbeit', label: 'in Arbeit', count: 36 }],
    steps_by_state: [{ key: null, label: null, count: 2 }],
    card: { record_id: '33333333-3333-4333-8333-333333333333', step_count: 18 },
  }
  const cardRead = request({ category: 'dev', objectType: undefined, recordRef: 'dev_card:1.101' })
  const devSearch = request({ category: 'dev', readMode: 'search',
    objectType: undefined, recordRef: undefined, question: 'Development evidence' })
  const cardNotice = 'Card state, step states, lanes and waiting reasons are plan records mirrored from the plan repository, not development knowledge. Read plan_records.card.read and plan_records.card.steps_read unchanged; steps_read returns step_count steps. The board reader decides access and supplies every value.'
  const missingNotice = 'No plan record with this card number was found in the plan mirror; this does not establish that the card does not exist.'
  const failureNotice = 'Plan records could not be read; card and step states remain unknown.'

  beforeEach(() => {
    // The full-record cursor includes its expiration, so compare equivalent pages at one instant.
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-02T10:00:00Z'))
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function adapter(planMirror?: (input: { cardKey?: string }) => Promise<PlanMirrorRecords | null>) {
    return new KnowledgeReadAdapter({} as never, {} as never, {
      planMirror,
      atomic: {
        async resolveDevObject({ question }) {
          if (question === '1.101') return { object_type: 'dev_card', source_external_id: '1.101' }
          return null
        },
        async read() {
          return {
            records: [{ ref: 'atomic_unit:test-plan-decision', label_key: 'dev.decision', status: 'active',
              sources: [{ source_ref: 'dev_ledger_event:test-plan-decision', role: 'supporting' }] }],
            revision: 'plan-mirror-test', examinedCount: 1, omittedCount: 0,
            participation: { considered: 0, without_units: 0, unresolved: 0 },
          }
        },
      },
    })
  }

  it.each([cardRead, { ...devSearch, question: '1.101' }])(
    'supplies the exact Board calls for a development card (mode $readMode)', async input => {
      const planMirror = vi.fn(async () => mirror)
      const signal = new AbortController().signal
      const result = await adapter(planMirror).read({ ...input, signal })
      expect(planMirror).toHaveBeenCalledTimes(1)
      expect(planMirror).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER, cardKey: '1.101', signal })
      expect(result.meta).toMatchObject({ plan_records: { card: {
        ref: `custom_entity_record:${mirror.card!.record_id}`,
        read: { domain: 'board', read_mode: 'query_page', answer_contract: 'fact',
          board_id: `record_type:${mirror.card_type_id}`,
          board_filter: { kind: 'condition', field_key: 'number', field_type: 'text', operator: 'eq', value: '1.101' } },
        step_count: 18,
        steps_read: { domain: 'board', read_mode: 'query_page', answer_contract: 'list',
          board_id: `record_type:${mirror.step_type_id}`, count: 100,
          board_filter: { kind: 'condition', field_key: 'card', field_type: 'relation', operator: 'contains',
            value: { entity_type_key: 'plan_card', object_id: mirror.card!.record_id } } },
      } } })
      expect(result.meta.limitations.filter(line => line === cardNotice)).toEqual([cardNotice])
      await expectCompleteBrokerWire(result)
    },
  )

  it('names the missing category=dev on a development record_ref', async () => {
    await expect(adapter(async () => mirror).read({ ...cardRead, category: undefined }))
      .rejects.toThrow(/DEV_OBJECT_READ_NEEDS_CATEGORY_DEV/)
  })

  it('names the forbidden object_type on a development object read', async () => {
    await expect(adapter(async () => mirror).read({ ...cardRead, objectType: 'initiative' }))
      .rejects.toThrow(/DEV_OBJECT_READ_SELECTORS/)
  })

  it('discloses a missing mirrored card without implying absence', async () => {
    const result = await adapter(async () => ({ ...mirror, card: null })).read(cardRead)
    expect(result.meta).toHaveProperty('plan_records')
    expect(result.meta).not.toHaveProperty('plan_records.card')
    expect(result.meta.limitations.filter(line => line === missingNotice)).toEqual([missingNotice])
  })

  it.each([devSearch, { ...cardRead, recordRef: 'dev_topic:plan' }])(
    'supplies only state counts for an unscoped development read (mode $readMode)', async input => {
      const planMirror = vi.fn(async () => ({ ...mirror, card: null }))
      const result = await adapter(planMirror).read(input)
      expect(planMirror).toHaveBeenCalledTimes(1)
      expect(planMirror).toHaveBeenCalledWith({
        tenantId: TENANT, userId: USER, cardKey: undefined, signal: undefined,
      })
      expect(result.meta).toHaveProperty('plan_records', {
        cards_by_state: [{ state: 'in Arbeit', count: 36, read: {
          domain: 'board', read_mode: 'query_page', answer_contract: 'list',
          board_id: `record_type:${mirror.card_type_id}`,
          board_filter: { kind: 'condition', field_key: 'state', field_type: 'status', operator: 'in', values: ['in_arbeit'] },
          count: 100,
        } }],
        steps_by_state: [{ state: null, count: 2, read: {
          domain: 'board', read_mode: 'query_page', answer_contract: 'list',
          board_id: `record_type:${mirror.step_type_id}`,
          board_filter: { kind: 'condition', field_key: 'state', field_type: 'status', operator: 'is_empty' },
          count: 100,
        } }],
      })
      expect(result.meta.limitations).not.toContain(missingNotice)
    },
  )

  it('counts plan states beside the card read and only for its first page', async () => {
    const order: string[] = []
    const planMirror = vi.fn(async () => { order.push('counts'); return mirror })
    const records = ['one', 'two'].map(id => ({ ref: `atomic_unit:${id}`, label_key: 'dev.decision', status: 'active',
      sources: [{ source_ref: `dev_ledger_event:${id}`, role: 'supporting' }] }))
    const subject = new KnowledgeReadAdapter({} as never, {} as never, { planMirror, atomic: { async read() {
      await new Promise(resolve => setImmediate(resolve))
      order.push('card')
      return { records, revision: 'two-pages', examinedCount: 2, omittedCount: 0,
        participation: { considered: 0, without_units: 0, unresolved: 0 } }
    } } } as never)
    const first = await subject.read({ ...cardRead, requestedCount: 1 })
    expect(order).toEqual(['counts', 'card'])
    expect(first.meta).toHaveProperty('plan_records')
    const second = await subject.read({ ...cardRead, requestedCount: 1, cursor: first.meta.continuation.token! })
    // The card itself is read again: a later page checks the live version and rights.
    expect(order).toEqual(['counts', 'card', 'card'])
    expect(second.records[0]).toMatchObject({ ref: 'atomic_unit:two' })
    expect(second.meta).not.toHaveProperty('plan_records')
  })

  it('preserves the knowledge result when the mirror throws', async () => {
    const before = await adapter().read(cardRead)
    const result = await adapter(async () => { throw new Error('Mirror read failed') }).read(cardRead)
    expect(result).toEqual({ ...before, meta: { ...before.meta, limitations: [...before.meta.limitations, failureNotice] } })
  })

  it('leaves the knowledge result unchanged without a configured or present mirror', async () => {
    const before = await adapter().read(cardRead)
    expect(before.meta).not.toHaveProperty('plan_records')
    expect(before.meta.limitations).not.toContain(missingNotice)
    expect(await adapter(async () => null).read(cardRead)).toEqual(before)
  })
})

describe('stored contact overview with current Atomic detail', () => {
  function storedFirst(summary = 'Nora works in communication and uses Brevo.', matched = 1) {
    const wikiPage = page({ summary: { statement: summary, unit_ids: ['u1'] } })
    const calls = { wiki: 0, atomic: 0 }
    const atomicRequests: unknown[] = []
    const historicalRequests: unknown[] = []
    const atomicPage = {
      records: Array.from({ length: 3 }, (_, index) => ({
        ref: `atomic_unit:detail-${index}`, section: 'identity', sources: [],
        value: { type: 'string', value: `Current assertion ${index}` },
      })),
      revision: 'current-admitted-v1', examinedCount: 3, omittedCount: 0,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }
    const adapter = new KnowledgeReadAdapter({ read: async input => {
      expect(input).toMatchObject({ tenantId: TENANT, userId: USER, objectType: 'contact', objectId: NORA })
      calls.wiki++; return wikiPage
    } }, { list: async () => contactList({ matched }) }, { atomic: { read: async input => {
      calls.atomic++; atomicRequests.push(input); return atomicPage
    } }, retrieval: { searchHistorical: async input => {
      historicalRequests.push(input); return { records: [], total: 0, revision: 'synthetic-history-v1' }
    } } })
    return { adapter, calls, wikiPage, atomicPage, atomicRequests, historicalRequests }
  }

  it('falls back from an empty Wiki and binds its continuation to the requested source state', async () => {
    const inactive = { served: 'inactive' as const, inactive_matching: 2, inactive_total: 2 }
    const empty = page({ sections: sectionsWith({}) })
    const references = ['atomic_unit:test-one', 'atomic_unit:test-two']
    const read = vi.fn(async () => ({
      records: references.map(ref => ({ ref, sources: [], source_state: 'inactive' })),
      revision: 'same-data', examinedCount: 2, omittedCount: 0, sourceState: inactive,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }))
    const adapter = new KnowledgeReadAdapter({ read: async () => empty }, { list: async () => contactList({ matched: 1 }) },
      { atomic: { read } })
    const input = request({ requestedCount: 1 })
    const first = await adapter.read(input)
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ sourceState: 'auto' }))
    expect(first.records.map(record => record.ref)).toEqual([references[0]])
    expect(first.meta).toMatchObject({ source_state: inactive, coverage: { negative_claims_allowed: false } })
    expect(first.meta.limitations.join(' ')).toContain('never present it as verified')
    const cursor = first.meta.continuation.token!
    expect((await adapter.read({ ...input, cursor })).records.map(record => record.ref)).toEqual([references[1]])
    await expect(adapter.read({ ...input, cursor, sourceState: 'inactive' })).rejects.toMatchObject({ reason: 'query_mismatch' })
    const explicitlyInactive = await adapter.read({ ...input, sourceState: 'inactive' })
    await expect(adapter.read({ ...input, cursor: explicitlyInactive.meta.continuation.token! }))
      .rejects.toMatchObject({ reason: 'query_mismatch' })
  })

  it('preserves the exact subject and label for the inactive recovery read', async () => {
    const readExactSubject = vi.fn(async () => ({
      records: [{ ref: 'atomic_unit:active', sources: [], source_state: 'active' }],
      revision: 'source-state', examinedCount: 2, omittedCount: 0,
      sourceState: { served: 'active' as const, inactive_matching: 1, inactive_total: 1 },
      exactSubject: { complete: true, limitations: [] },
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }))
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: { read: async () => null, readExactSubject } })
    const input = request({ objectType: undefined, recordRef: undefined, name: undefined,
      subject: { type: 'user', id: USER }, label: 'chat.source_fact' })
    const result = await adapter.read(input)
    expect(result.meta).toMatchObject({ source_state: { inactive_matching: 1, read: { source_state: 'inactive' } } })
    expect(result.meta.limitations.join(' ')).toContain('Repeat the same read with source_state="inactive"')
    await adapter.read({ ...input, sourceState: 'inactive' })
    expect(readExactSubject).toHaveBeenLastCalledWith(expect.objectContaining({
      subject: { type: 'user', id: USER }, label: 'chat.source_fact', sourceState: 'inactive',
    }))
  })

  it('5.62 orders only the open-work profile by pending state and newest date, retaining all refs and scoped pagination', async () => {
    const { adapter, wikiPage } = storedFirst()
    const make = (index: number, work_state: NonNullable<WikiItem['work_state']>, observed_at: string, section: WikiSectionKey = 'current') =>
      wikiItem(index, { work_state, observed_at, section })
    const pendingNew = make(1, 'pending', '2026-11-05')
    const mixed = make(2, 'mixed', '2026-11-03', 'commitments')
    const pendingOld = make(3, 'pending', '2026-10-01', 'commitments')
    const unknown = make(4, 'unknown', '2026-11-04')
    const completed = make(5, 'completed', '2026-11-06')
    const context = make(6, 'not_applicable', '2026-11-07', 'identity')
    const recent = make(7, 'pending', '2026-11-08', 'recent_changes')
    const source = make(8, 'completed', '2026-11-09', 'sources')
    wikiPage.sections = sectionsWith({ current: [completed, unknown, pendingNew], commitments: [pendingOld, mixed],
      identity: [context], recent_changes: [recent], sources: [source] })
    const normalInput = request({ requestedCount: 3 })
    const normal = await adapter.read(normalInput)
    expect(normal.records[0].ref).toBe(`wiki_item:${context.item_key}`)
    expect(normal.meta).not.toHaveProperty('work_order')
    const scoped = { ...normalInput, openWorkChatThreadId: '55555555-5555-4555-8555-555555555555' }
    const first = await adapter.read(scoped)
    expect(first.meta).toHaveProperty('work_order', 'work_state_newest_first.v1')
    const refs = first.records.map(record => record.ref)
    let cursor = first.meta.continuation.token
    while (cursor) { const page = await adapter.read({ ...scoped, cursor }); refs.push(...page.records.map(record => record.ref)); cursor = page.meta.continuation.token }
    expect(refs).toEqual([pendingNew, mixed, pendingOld, unknown, context, completed, source, recent].map(item => `wiki_item:${item.item_key}`))
    expect(new Set(refs).size).toBe(8)
    expect((await adapter.read(normalInput)).records).toEqual(normal.records)
    await expect(adapter.read({ ...normalInput, cursor: first.meta.continuation.token! })).rejects.toThrow()
    await expect(adapter.read({ ...scoped, openWorkChatThreadId: '66666666-6666-4666-8666-666666666666', cursor: first.meta.continuation.token! })).rejects.toThrow()
  })

  it('keeps admitted profile items readable when the stored page has no summary', async () => {
    const { adapter, wikiPage } = storedFirst('A summary that is not available on the served page.')
    wikiPage.summary = null
    const first = await adapter.read(request({ requestedCount: 1 }))
    expect(first.records).toHaveLength(1)
    expect((first.meta as any).stored_profile.summary).toBeNull()
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.continuation.token).toBeTruthy()
  })

  it('continues the same stored content while reporting changed background progress separately', async () => {
    const { adapter, wikiPage } = storedFirst()
    const first = await adapter.read(request({ requestedCount: 1 }))
    wikiPage.generation.state = 'regenerating'
    wikiPage.generation.in_progress = true
    wikiPage.generation.reason = 'PROJECTION_INVALIDATED'
    wikiPage.generation.regeneration = { status: 'running', units_newer_than_page: 1,
      queued_at: '2026-10-28T11:59:44.450Z', started_at: '2026-10-28T12:03:20.225Z',
      last_error_at: null, last_error_reason: null }
    const next = await adapter.read(request({ requestedCount: 1,
      cursor: first.meta.continuation.token! }))
    expect(next.records[0]?.ref).not.toBe(first.records[0]?.ref)
    expect((next.meta as any).stored_profile).toMatchObject({ state: 'regenerating',
      regeneration: { started_at: '2026-10-28T12:03:20.225Z' } })
  })

  it('reassembles oversized item JSON exactly across background-status changes', async () => {
    const { adapter, wikiPage } = storedFirst()
    const item = wikiPage.sections.find(section => section.key === 'current')!.items[0]!
    item.statement = 'Vollständige belegte Originalaussage. '.repeat(8_000)
    wikiPage.sections = [{ key: 'current', items: [item] }]
    const input = request()
    let result = await adapter.read(input)
    let serialized = ''
    for (;;) {
      const fragment = result.records[0]?.content_fragment as { text: string } | undefined
      expect(fragment).toBeDefined()
      serialized += fragment!.text
      const cursor = result.meta.continuation.token
      if (!cursor) break
      wikiPage.generation.state = 'regenerating'
      wikiPage.generation.in_progress = true
      wikiPage.generation.regeneration = { ...wikiPage.generation.regeneration,
        status: 'running', started_at: new Date(1_793_189_000_000 + serialized.length).toISOString() }
      result = await adapter.read({ ...input, cursor })
      expect((result.meta as any).stored_profile.regeneration.started_at)
        .toBe(wikiPage.generation.regeneration.started_at)
    }
    const restored = JSON.parse(serialized)
    expect(restored.item.statement).toBe(item.statement)
    expect(restored.page_context.generation).not.toHaveProperty('regeneration')
    expect(restored.page_context.generation_status_in).toBe('read_adapter_meta.stored_profile')
  })

  it('indexes later summary evidence on page one without advancing or duplicating list pagination', async () => {
    const { adapter, wikiPage } = storedFirst('A dated, supported fact.')
    const later = wikiPage.sections.find(section => section.key === 'decisions')!.items[0]!
    later.work_state = 'completed'
    wikiPage.sections.find(section => section.key === 'current')!.items[0]!.work_state = 'pending'
    later.sources = [{ source_ref: 'email_message:original-mail', object_type: 'email_message',
      label: 'E-Mail · Projektentscheidung · 15. September 2026 18:01',
      observed_at: '2026-09-15T16:01:00.000Z', href: '/mail/original-mail' }]
    wikiPage.summary.unit_ids = [...later.unit_ids, 'unresolved-summary-unit']
    // A source-catalogue view is not a second factual record.
    wikiPage.sections.find(section => section.key === 'sources')!.items = [{ ...later, item_key: 'catalogue-copy' }]
    const input = request({ requestedCount: 1 })
    const first = await adapter.read(input)
    const summary = (first.meta as any).stored_profile.summary
    const citations = (first.meta as any).knowledge_citations
    expect(summary.supporting_records).toHaveLength(1)
    const support = summary.supporting_records[0]
    expect(support.ref).toBe(`wiki_item:${later.item_key}`)
    expect(support.statement).toBe(later.statement)
    expect(support.work_state).toBe('completed')
    expect(first.records[0]).toMatchObject({ work_state: 'pending' })
    expect(support.observed_at).toBe(later.observed_at)
    expect(support.source_index.map((index: number) => citations.sources.find((source: any) => source.index === index)))
      .toEqual(later.sources.map((source, index) => ({ index, source_ref: source.source_ref, label: source.label })))
    expect(summary.unit_index.map((index: number) => citations.units.find((unit: any) => unit.index === index).unit_id))
      .toEqual(later.unit_ids)
    expect(citations.units.some((unit: any) => unit.unit_id === 'unresolved-summary-unit')).toBe(false)
    expect(first.records).toHaveLength(1)
    expect(first.records[0]!.ref).toBe(`wiki_item:${wikiItem(1).item_key}`)
    await expectCompleteBrokerWire(first)
    const seen = first.records.map(record => record.ref)
    let cursor = first.meta.continuation.token
    while (cursor) {
      const next = await adapter.read({ ...input, cursor })
      expect((next.meta as any).stored_profile).not.toHaveProperty('summary')
      seen.push(...next.records.map(record => record.ref))
      await expectCompleteBrokerWire(next)
      cursor = next.meta.continuation.token
    }
    expect(seen).toEqual([`wiki_item:${wikiItem(1).item_key}`, `wiki_item:${later.item_key}`, 'wiki_item:catalogue-copy'])
  })

  it('serves the stored profile first, keeps Wiki paging separate and retains every Atomic list/detail record', async () => {
    const { adapter, calls, wikiPage, atomicPage } = storedFirst()
    const input = request({ requestedCount: 1 })
    const first = await adapter.read(input)
    expect(calls).toEqual({ wiki: 1, atomic: 0 })
    expect((first.meta as any).stored_profile.summary).toMatchObject(wikiPage.summary)
    expect(first.records[0]?.ref).toBe(`wiki_item:${wikiItem(1).item_key}`)
    await expectCompleteBrokerWire(first)
    const second = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    expect(second.records[0]?.ref).toBe(`wiki_item:${wikiItem(2).item_key}`)
    expect((second.meta as any).stored_profile.summary_on_first_page).toBe(true)
    expect((second.meta as any).stored_profile).not.toHaveProperty('summary')
    expect((second.meta as any).stored_profile).not.toHaveProperty('summary_in')
    expect(calls).toEqual({ wiki: 2, atomic: 0 })

    const atomic = await adapter.read({ ...input, cursor: (first.meta as any).atomic_detail.knowledge_cursor })
    expect(calls).toEqual({ wiki: 2, atomic: 1 })
    expect(atomic.records[0]?.ref).toBe(atomicPage.records[0]?.ref)
    expect(atomic.meta.limitations.join(' ')).toContain('Use each assertion’s origin_label for attribution')
    expect(atomic.meta.limitations.join(' ')).toContain('owner statements win over derived knowledge')
    const table = (atomic.meta as any).atomic_window
    const detail = await adapter.read({ ...input, cursor: table.full_record_cursor_prefix + atomic.records[0]!.full_record_cursor_suffix })
    expect(detail.records[0]?.value).toEqual(atomicPage.records[0]?.value)
    const seen = atomic.records.map(row => row.ref)
    let cursor = atomic.meta.continuation.token
    while (cursor) {
      const next = await adapter.read({ ...input, cursor })
      seen.push(...next.records.map(row => row.ref)); cursor = next.meta.continuation.token
      await expectCompleteBrokerWire(next)
    }
    expect(seen).toEqual(atomicPage.records.map(row => row.ref))
    expect(calls.wiki).toBe(2)
    // The unsectioned Atomic binding is accepted independently of a new Wiki head.
    wikiPage.projection!.head_version++
    const legacy = encodeReadOffsetCursor({ scope: { tenantId: TENANT, actorId: USER }, adapter: 'knowledge',
      shape: 'knowledge.object_page', binding: readCursorBinding({ tenant: TENANT, user: USER,
        objectType: 'contact', recordRef: `person:${NORA}`, name: null, category: null, question: null,
        section: null, count: 1, source: 'current_atomic_units_v1' }), revision: atomicPage.revision,
      position: { offset: 1, character: 0 } })
    expect((await adapter.read({ ...input, cursor: legacy })).records[0]?.ref).toBe(atomicPage.records[1]?.ref)
  })

  it.each([undefined, 'contact'] as const)('serves a structured person search (%s) from storage and retains the original search, detail and history', async objectType => {
    const { adapter, calls, wikiPage, atomicPage, atomicRequests, historicalRequests } = storedFirst()
    const input = request({ readMode: 'search', objectType, recordRef: undefined,
      name: 'Nora Sonntag', question: 'What is known?', requestedCount: 1 })
    const first = await adapter.read(input)
    expect(calls).toEqual({ wiki: 1, atomic: 0 })
    expect((first.meta as any).stored_profile.summary).toMatchObject(wikiPage.summary)
    await expectCompleteBrokerWire(first)
    const wikiNext = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    expect(wikiNext.records[0]?.ref).toBe(`wiki_item:${wikiItem(2).item_key}`)
    expect((wikiNext.meta as any).stored_profile.summary_on_first_page).toBe(true)
    expect((wikiNext.meta as any).stored_profile).not.toHaveProperty('summary')
    const original = await adapter.read({ ...input, cursor: (first.meta as any).atomic_detail.knowledge_cursor })
    expect(original.meta.query_shape).toBe('knowledge.atomic_search')
    expect(atomicRequests[0]).toMatchObject({ tenantId: TENANT, userId: USER, question: 'Nora Sonntag What is known?' })
    expect(atomicRequests[0]).not.toHaveProperty('objectType')
    expect(atomicRequests[0]).not.toHaveProperty('objectId')
    const seen = original.records.map(record => record.ref)
    let cursor = original.meta.continuation.token
    while (cursor) {
      const next = await adapter.read({ ...input, cursor })
      seen.push(...next.records.map(record => record.ref)); cursor = next.meta.continuation.token
      await expectCompleteBrokerWire(next)
    }
    expect(seen).toEqual(atomicPage.records.map(record => record.ref))
    const detail = await adapter.read({ ...input, cursor: (original.meta as any).atomic_window.full_record_cursor_prefix + original.records[0]!.full_record_cursor_suffix })
    expect(detail.records[0]?.value).toEqual(atomicPage.records[0]?.value)
    const history = await adapter.read({ ...input, cursor: (original.meta as any).historical_search.knowledge_cursor })
    expect(history.meta.query_shape).toBe('knowledge.historical_search')
    expect(historicalRequests).toHaveLength(1)
    expect(calls.wiki).toBe(2)
  })

  it.each([0, 2])('keeps original search reachable when the person book returns %s matches, without choosing a person', async matched => {
    const { adapter, calls, atomicPage } = storedFirst(undefined, matched)
    const input = request({ readMode: 'search', objectType: undefined, recordRef: undefined,
      name: 'Nora Sonntag', question: 'What is known?' })
    const resolution = await adapter.read(input)
    expect(calls).toEqual({ wiki: 0, atomic: 0 })
    expect((resolution.meta as any).stored_profile).toBeUndefined()
    expect(resolution.meta.coverage.negative_claims_allowed).toBe(false)
    const original = await adapter.read({ ...input, cursor: (resolution.meta as any).atomic_detail.knowledge_cursor })
    expect(original.records.map(record => record.ref)).toEqual(atomicPage.records.map(record => record.ref))
    expect(calls).toEqual({ wiki: 0, atomic: 1 })
    await expectCompleteBrokerWire(resolution)
  })

  it('binds the named-search start to tenant, actor and exact selectors before the original search', async () => {
    const { adapter, calls } = storedFirst()
    const input = request({ readMode: 'search', objectType: undefined, recordRef: undefined,
      name: 'Nora Sonntag', question: 'What is known?', requestedCount: 1 })
    const first = await adapter.read(input)
    const cursor = (first.meta as any).atomic_detail.knowledge_cursor
    for (const change of [{ userId: NORA }, { tenantId: NORA }, { name: 'Other person' },
      { question: 'Changed question' }, { requestedCount: 2 },
      { cursor: cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A') }]) {
      await expect(adapter.read({ ...input, cursor, ...change })).rejects.toThrow()
    }
    expect(calls).toEqual({ wiki: 1, atomic: 0 })
  })

  it('refuses actor/tenant/selector substitution and tampering before the Atomic start read', async () => {
    const { adapter, calls } = storedFirst()
    const input = request({ requestedCount: 1 })
    const first = await adapter.read(input)
    const cursor = (first.meta as any).atomic_detail.knowledge_cursor
    for (const change of [{ userId: NORA }, { tenantId: NORA }, { recordRef: `person:${INITIATIVE}` },
      { requestedCount: 2 }, { question: 'Changed question' }, { cursor: 'r1.bnVsbA.invalid' }, { cursor: cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A') }]) {
      await expect(adapter.read({ ...input, cursor, ...change })).rejects.toThrow()
    }
    expect(calls).toEqual({ wiki: 1, atomic: 0 })
  })

  it('keeps an oversized stored summary lossless through the existing fragment cursor', async () => {
    const { adapter, wikiPage } = storedFirst('ä'.repeat(40_000))
    const input = request({ requestedCount: 1 })
    let result = await adapter.read(input)
    let serialized = ''
    for (;;) {
      await expectCompleteBrokerWire(result)
      const fragment = result.records[0]!.content_fragment as { text: string; end: number; total: number }
      if (serialized.length === 0) {
        expect((result.meta as any).stored_profile.summary_in).toContain('page_context.summary')
      } else {
        expect((result.meta as any).stored_profile.summary_on_first_page).toBe(true)
        expect((result.meta as any).stored_profile).not.toHaveProperty('summary_in')
        expect((result.meta as any).stored_profile).not.toHaveProperty('summary')
      }
      serialized += fragment.text
      if (fragment.end === fragment.total) break
      result = await adapter.read({ ...input, cursor: result.meta.continuation.token! })
    }
    expect(JSON.parse(serialized).page_context.summary).toEqual(wikiPage.summary)
    expect(JSON.parse(serialized).page_context.summary_support_items).toEqual([
      { section: 'current', item: wikiPage.sections.find(section => section.key === 'current')!.items[0] },
    ])
    const next = await adapter.read({ ...input, cursor: result.meta.continuation.token! })
    expect(next.records[0]?.ref).toBe(`wiki_item:${wikiItem(2).item_key}`)
    expect((next.meta as any).stored_profile.summary_on_first_page).toBe(true)
    expect((next.meta as any).stored_profile).not.toHaveProperty('summary')
    expect(JSON.stringify(next)).not.toContain(wikiPage.summary!.statement)
  })

  it('suppresses repeated summary metadata while preserving existing later-item character cursors', async () => {
    const { adapter, wikiPage } = storedFirst('First-page summary only.')
    const oversized = `Full later item: ${'ä'.repeat(40_000)}`
    wikiPage.sections.find(section => section.key === 'decisions')!.items[0]!.statement = oversized
    const input = request({ requestedCount: 1 })
    const first = await adapter.read(input)
    expect((first.meta as any).stored_profile.summary).toMatchObject(wikiPage.summary)
    const laterItem = wikiPage.sections.find(section => section.key === 'decisions')!.items[0]!
    // This is the fragment representation behind issued cursors. Resume a signed cursor in its
    // middle: removing the repeated summary from this payload would shift its character offsets.
    // Background progress is reported beside the fragment, not inside it.
    const { state: _state, in_progress: _inProgress, reason: _reason, regeneration: _regeneration,
      ...generation } = wikiPage.generation
    const original = JSON.stringify({ section: 'decisions', item: laterItem, page_context: {
      subject: wikiPage.subject, summary: wikiPage.summary, coverage: wikiPage.coverage,
      limitations: wikiPage.limitations, limitations_truncated: wikiPage.limitations_truncated,
      renderer_version: wikiPage.generation.renderer_version, generation,
      generation_status_in: 'read_adapter_meta.stored_profile', section_overflow: null,
    } })
    const codePoints = Array.from(original)
    const oldOffset = 1024
    const claims = JSON.parse(Buffer.from(first.meta.continuation.token!.split('.')[1]!, 'base64url').toString('utf8'))
    const existingCursor = encodeReadOffsetCursor({ scope: { tenantId: TENANT, actorId: USER },
      adapter: 'knowledge', shape: claims.s, binding: claims.b, revision: claims.r,
      position: { offset: 1, character: oldOffset } })
    let result = await adapter.read({ ...input, cursor: existingCursor })
    let serialized = codePoints.slice(0, oldOffset).join('')
    for (;;) {
      await expectCompleteBrokerWire(result)
      expect((result.meta as any).stored_profile.summary_on_first_page).toBe(true)
      expect((result.meta as any).stored_profile).not.toHaveProperty('summary')
      expect((result.meta as any).stored_profile).not.toHaveProperty('summary_in')
      const fragment = result.records[0]!.content_fragment as { text: string; offset: number; end: number; total: number }
      expect(fragment.offset).toBe(Array.from(serialized).length)
      expect(fragment.total).toBe(codePoints.length)
      expect(fragment.text).toBe(codePoints.slice(fragment.offset, fragment.end).join(''))
      serialized += fragment.text
      if (fragment.end === fragment.total) break
      result = await adapter.read({ ...input, cursor: result.meta.continuation.token! })
    }
    expect(serialized).toBe(original)
    const reconstructed = JSON.parse(serialized)
    expect(reconstructed.item.statement).toBe(oversized)
    expect(reconstructed.item.sources).toEqual(wikiPage.sections.find(section => section.key === 'decisions')!.items[0]!.sources)
    expect(reconstructed.page_context.summary).toEqual(wikiPage.summary)
    expect(reconstructed.page_context.coverage).toEqual(wikiPage.coverage)
  })
})


describe('B05 sender identity without a contact', () => {
  const sender = { address: 'person@example.com', display_name: 'Recorded Sender' }
  function senderHarness(senders = [sender], matchedContacts = 0) {
    const read = vi.fn(async (_scope: import('./KnowledgeAtomicReadGateway').KnowledgeAtomicReadInput) => ({
      records: [0, 1].map(index => ({ ref: `atomic_unit:sender-${index}`, section: 'identity',
        unit_type: 'fact', label_key: 'person.attribute', value: { value: `Sourced fact ${index}` },
        sources: [{source_ref:'email_message:original',subject:'Recorded source',sent_at:'2026-10-21T10:00:00Z'}] })),
      revision: 'sender-version-1', examinedCount: 2, omittedCount: 0,
      participation: {considered: 1, without_units: 0, unresolved: 0},
    }))
    const resolveMailPerson = vi.fn(async () => senders)
    const wiki = {read: vi.fn(async () => page())}
    const contacts = {list: vi.fn(async () => contactList({matched: matchedContacts}))}
    return { read, resolveMailPerson, wiki, contacts,
      adapter: new KnowledgeReadAdapter(wiki, contacts, {atomic:{read,resolveMailPerson}}) }
  }
  it('uses the actual From identity and preserves that scope across search, summary and detail continuations', async () => {
    const {adapter,read,wiki,resolveMailPerson} = senderHarness()
    const input = request({readMode:'search',recordRef:undefined,name:'Recorded Sender',requestedCount:1})
    const first = await adapter.read(input)
    expect(first.meta.answerability.resolution).toMatchObject({method:'sender_header',outcome:'unambiguous'})
    expect((first.meta as any).person_identity).toMatchObject({...sender,contact_created:false})
    expect(read.mock.calls[0]?.[0]).toMatchObject({mailPersonAddress:sender.address,tenantId:TENANT,userId:USER})
    expect(read.mock.calls[0]?.[0]).not.toHaveProperty('objectId')
    expect(wiki.read).not.toHaveBeenCalled()
    const second = await adapter.read({...input,cursor:first.meta.continuation.token!})
    expect(second.records[0]?.ref).not.toBe(first.records[0]?.ref)
    const detailCursor = (first.meta as any).atomic_window.full_record_cursor_prefix + first.records[0]!.full_record_cursor_suffix
    const detail = await adapter.read({...input,cursor:detailCursor})
    expect(detail.records[0]?.ref).toBe(first.records[0]?.ref)
    expect(resolveMailPerson).toHaveBeenCalledTimes(3)
    expect(read.mock.calls.every(([scope]) => scope.mailPersonAddress === sender.address)).toBe(true)
    await expectCompleteBrokerWire(first)
    await expectCompleteBrokerWire(second)
  })
  it('asks once when author headers resolve different addresses and reads no person knowledge', async () => {
    const {adapter,read,wiki} = senderHarness([sender,{...sender,address:'other@example.com'}])
    const result = await adapter.read(request({recordRef:undefined,name:'Recorded Sender'}))
    expect(result.meta.answerability.resolution).toMatchObject({method:'sender_header',outcome:'ambiguous',address_count:2})
    expect(result.records).toEqual([sender,{...sender,address:'other@example.com'}].map(row=>({name:row.display_name,address:row.address})))
    expect(result.meta.limitations.join(' ')).toContain('Bitte einmal')
    expect(read).not.toHaveBeenCalled()
    expect(wiki.read).not.toHaveBeenCalled()
  })
  it('uses an exact sender address for the follow-up without re-running fuzzy contact-name matching', async () => {
    const {adapter,contacts,resolveMailPerson,read} = senderHarness()
    const result = await adapter.read(request({recordRef:undefined,name:sender.address}))
    expect(result.meta.answerability.resolution?.outcome).toBe('unambiguous')
    expect(contacts.list).not.toHaveBeenCalled()
    expect(resolveMailPerson).toHaveBeenCalledWith(expect.objectContaining({name:sender.address}))
    expect(read).toHaveBeenCalledWith(expect.objectContaining({mailPersonAddress:sender.address}))
  })
  it('keeps the existing contact identity authoritative when the contact book is ambiguous', async () => {
    const {adapter,resolveMailPerson,read} = senderHarness([sender],2)
    const result = await adapter.read(request({recordRef:undefined,name:'Recorded Sender'}))
    expect(result.meta.answerability.resolution?.outcome).toBe('ambiguous')
    expect(resolveMailPerson).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })
})


describe('1.4 stored Chat A/B canonical free-knowledge replay', () => {
  it.each([
    ['fb7b967c-51d8-4b1a-ae13-0e1d0aafb78a', 'Testdaten B05 Neria Falken T235612W1', 'MailerLite'],
    ['5e5f7e52-aab5-456c-a86e-b69dae5027a0', 'Testdaten B05 Silvan Eberst T235938W2', 'CleverReach'],
    ['9d93319e-a8bc-4f9a-a9fc-80cf6226be34', 'Testdaten B05 Maren Quell T000257W3', 'Brevo'],
  ])('returns the thread fact and its original chat source for %s without a CRM identity', async (threadId, name, tool) => {
    const quote = `${name} nutzt ${tool}.`
    const record = {ref:`atomic_unit:replay-${threadId}`,subject_ref:`chat_thread:${threadId}`,
      value:{type:'string',value:quote},sources:[{source_ref:`chat_thread:${threadId}`,domain:'chat',
        record_ref:`chat_thread:${threadId}`,read_mode:'transcript',answer_contract:'research',
        title:'Earlier TEST chat A',occurred_at:'2026-11-06T23:56:13Z',quote_text:quote}]}
    const atomic = vi.fn().mockResolvedValue({records:[record],revision:'replay-v1',examinedCount:1,omittedCount:0,
      participation:{considered:0,without_units:0,unresolved:0}})
    const adapter = new KnowledgeReadAdapter({read:async()=>{throw Error('Must not require an object page')}},
      {list:async()=>{throw Error('Must not require a CRM identity')}}, {
        atomic:{read:atomic}, retrieval:{searchHistorical:async()=>{throw Error('Current fact must be returned first')}},
      })
    const question = `Welches E-Mail-Marketing-Tool nutzt ${name}?`
    const input = request({readMode:'search',recordRef:undefined,objectType:undefined,question,requestedCount:2})
    const first = await adapter.read(input)
    expect(first.meta.query_shape).toBe('knowledge.atomic_search')
    expect(atomic).toHaveBeenCalledWith(expect.objectContaining({tenantId:TENANT,userId:USER,question}))
    const meta = first.meta as typeof first.meta & {atomic_window:{full_record_cursor_prefix:string}}
    const cursor = meta.atomic_window.full_record_cursor_prefix+String(first.records[0]?.full_record_cursor_suffix)
    const detail = await adapter.read({...input,cursor})
    expect(detail.records).toEqual([{ ...record, origin_label: 'origin unknown' }])
    expect(JSON.stringify(detail.records)).toContain(tool)
    expect(JSON.stringify(detail.records)).toContain(quote)
  })
})
