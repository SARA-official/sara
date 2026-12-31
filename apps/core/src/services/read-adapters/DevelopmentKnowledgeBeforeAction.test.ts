import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { estimateTextTokensConservative } from '../../ai-employees/canonical/runtime/contextBudget'
import { renderDevelopmentKnowledgeLine, type DevelopmentKnowledgeEntry } from '../../ai-employees/canonical/sources/chat/chatMemoryModelView'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { developmentKnowledgeBeforeActionSchema, readDevelopmentKnowledgeBeforeAction, type DevelopmentKnowledgeBeforeActionInput } from './DevelopmentKnowledgeBeforeAction'
import { KnowledgeAtomicReadGateway, type KnowledgeAtomicReadResult } from './KnowledgeAtomicReadGateway'
import { compareDevelopmentRelevance, developmentKnowledgeClassifier, developmentKnowledgeKind, developmentLotseSelection } from './developmentKnowledgeRelevance'

// These reads stop at selection or at the owner guard. Keep store initialization out of the unit fixture.
vi.mock('../atomic-units/AtomicUnitStore', () => import('../atomic-units/AtomicUnitStoreDomain'))

vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextForRead = async ({ requestedTenantId }: { requestedTenantId: string }) => ({
    tenantId: requestedTenantId, tenantRole: 'owner', memberships: [{ tenant_id: requestedTenantId }],
  })
} }))
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', () => ({ SemanticSourceAdmissionService: class {
  read = async () => ({ sourceState: 'available', object: { sourceVersion: '1', sourceHash: 'aa' } })
} }))

const owner = {
  tenantId: SARA_OWNER_TENANT_ID, userId: '00000000-0000-4000-8000-000000000110',
}
const db = {} as Kysely<Database>
const input: DevelopmentKnowledgeBeforeActionInput = {
  role: 'kern-g',
  objects: [
    { type: 'file', key: './apps/core/src/feature.ts' },
    { type: 'card', key: '1.110' },
    { type: 'subplan', key: 'plans/teile/1.82.md' },
    { type: 'topic', key: 'Ranking' },
  ],
  question: 'Read evidence before changing the feature',
}
const candidate = {
  ref: 'atomic_unit:sample', label: 'dev.rule', subjectType: 'dev_topic', subjectKey: 'Unrelated',
  subjectObjectId: 'other', qualifiers: { fields: {} }, value: { value: 'Example' }, score: 0, observedAt: null,
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('development selection before an action', () => {
  it('uses the role pin, typed exact objects and S1 text scores in that order', () => {
    const classify = developmentKnowledgeClassifier(input.question, input.role, input.objects)
    const pin = classify({ ...candidate, qualifiers: { fields: {
      kind: 'rolenote', rule_key: 'kern-g/pinned', author_kind: 'owner',
    } }, value: { value: 'note kern-g pinned von owner pin:' } })
    const exact = [
      classify({ ...candidate, qualifiers: { fields: { paths: ['apps/core/src/feature.ts'] } } }),
      classify({ ...candidate, subjectType: 'dev_card', subjectKey: '1.110' }),
      classify({ ...candidate, subjectType: 'dev_card', subjectKey: '1.82' }),
      classify({ ...candidate, subjectKey: 'ranking' }),
    ]
    const text = classify({ ...candidate, score: 20 })
    expect([text!, ...exact.map(stage => stage!), pin!].sort(compareDevelopmentRelevance).map(row => row.stage))
      .toEqual(['structure', 'structure', 'structure', 'structure', 'text', 'baseline'])
    // The pin names no object of the question, so a word hit cannot make it binding in scope.
    expect(pin).toMatchObject({ stage: 'baseline', ownerPin: true, pinInScope: false, bindingInScope: false })
    expect(classify({ ...candidate, qualifiers: { fields: { paths: ['apps/core/src/feature.tsx'] } } })).toBeUndefined()
    expect(classify({ ...candidate, subjectType: 'dev_card', subjectKey: '1.110.2' })).toBeUndefined()
    expect(classify({ ...candidate, qualifiers: { fields: {
      kind: 'rolenote', rule_key: 'planner/pinned', author_kind: 'owner',
    } }, value: { value: 'note planner pinned von owner pin:' } })).toBeUndefined()
  })

  it('orders binding rules by action, explicit structure, lexical score and authority', () => {
    const classify = developmentKnowledgeClassifier('Shipment status', 'kern-g', [{ type: 'card', key: '1.110' }])
    const pin = (slug: string, score: number, card?: string) => classify({
      ...candidate, ref: slug, score, qualifiers: { fields: {
        kind: 'rolenote', rule_key: `alle/${slug}`, author_kind: 'owner', ...(card ? { cards: [card] } : {}),
      } }, value: { value: `note alle ${slug} von owner pin:` },
    })!
    const unrelated = pin('unrelated', 0)
    const high = pin('high', 10)
    const low = pin('low', 1)
    const structure = pin('structured', 0, '1.110')
    expect([unrelated, low, high, structure].sort(compareDevelopmentRelevance).map(row => row.ref))
      .toEqual(['structured', 'high', 'low', 'unrelated'])
    expect(unrelated.bindingInScope).toBe(false)
    expect(structure.structureMatch).toBe('card: 1.110')
  })

  it('preserves role scope even for an exact object and keeps each part of a note', () => {
    const classify = developmentKnowledgeClassifier('Card 1.110', 'lane:kern-g')
    const rule = { ...candidate, subjectType: 'dev_card', subjectKey: '1.110' }
    const note = (role: string, part: number) => ({ fields: {
      author_kind: 'owner', kind: 'rolenote', rule_key: role + '/scope', event_id: 'evt_1', part_number: part,
    } })
    expect(classify({ ...rule, qualifiers: note('dm', 1) })).toBeUndefined()
    expect(classify({ ...rule, qualifiers: note('lane', 1) })?.structureMatch).toBe('card: 1.110')
    const records = [1, 2].map(part => ({ ref: 'atomic_unit:' + part, qualifiers: note('lane', part),
      label_key: 'dev.rule', development_action_targets: [{ type: 'dev_card', key: '1.110' }] }))
    expect(developmentLotseSelection(records, [], Date.now()).shown).toBe(2)
  })

  it('reads findings that are failed attempts or problems along with rules, decisions and issues', () => {
    expect(developmentKnowledgeKind('dev.finding', { kind: 'attempt', outcome: 'failed' })).toBe('attempt')
    expect(developmentKnowledgeKind('dev.finding', { kind: 'attempt', outcome: 'worked' })).toBeUndefined()
    expect(developmentKnowledgeKind('dev.finding', { kind: 'stoerung' })).toBe('issue')
    expect(developmentKnowledgeKind('dev.finding', { kind: 'research' })).toBeUndefined()
    expect(developmentKnowledgeKind('dev.issue', { kind: 'fix' })).toBe('fix')
  })

  it('shows one note per rule_key and ledger event in the lotse selection', () => {
    const now = Date.parse('2026-12-12T09:00:00Z')
    const note = (ref: string, ruleKey: string, eventId: string, wording: string) => ({
      ref, label_key: 'dev.rule', development_action_targets: [], observed_at: '2026-12-11T09:00:00Z',
      value: { value: wording },
      qualifiers: { fields: { kind: 'rolenote', rule_key: ruleKey, event_id: eventId, author_kind: 'owner' } },
    })
    const selection = developmentLotseSelection([
      note('atomic_unit:aaaa', 'alle/priorities-and-lanes', 'evt_1', 'Note A'),
      note('atomic_unit:bbbb', 'alle/priorities-and-lanes', 'evt_1', 'Note A longer'),
      note('atomic_unit:cccc', 'alle/other', 'evt_2', 'Other note'),
      note('atomic_unit:dddd', 'alle/priorities-and-lanes', 'evt_3', 'Note A again'),
    ], [], now)
    expect(selection.ordered.map(record => record.ref)).toEqual(['atomic_unit:bbbb', 'atomic_unit:cccc'])
  })

  it('preserves lineage and sends the same read to the inactive door only on explicit continuation', async () => {
    const unit = {
      ref: 'atomic_unit:current', label_key: 'dev.rule', development_kind: 'rule',
      development_subject_type: 'dev_card', development_subject_key: '1.110', development_stage: 'structure',
      value: { value: 'Use the recorded source …[gekürzt, Volltext: ledger:evt_1234567890abcdef1234]' },
      development_structure_match: 'card: 1.110', valid_from: '2026-12-07T10:00:00Z', valid_until: null,
      qualifiers: { fields: { truncated: true, full_text_ref: 'ledger:evt_full' } },
      sources: [{ source_ref: 'dev_ledger_event:source', source_version: '2' }],
    }
    const page: KnowledgeAtomicReadResult = {
      records: [unit], revision: 'active-revision', examinedCount: 2, omittedCount: 0, developmentInactiveMatching: 1,
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }
    const read = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, revision: 'inactive-revision', records: [{
        ref: 'atomic_unit:retired', label_key: 'dev.rule', development_kind: 'rule',
        development_notice_fields: { kind: 'rolenote', rule_key: 'alle/prior-rule' },
        status: 'superseded', lifecycle_notice: true, valid_from: null, valid_until: '2026-12-07T10:00:00Z',
        sources: [{ source_ref: 'dev_ledger_event:older', source_version: '1' }],
      }] })
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const active = await runWithDatabaseTenantContext(owner, () => readDevelopmentKnowledgeBeforeAction(db, input))
    expect(active).toMatchObject({
      records: [{ ref: unit.ref, version: '2', valid_from: unit.valid_from, valid_until: null,
        source_ref: 'dev_ledger_event:source', wording: 'Use the recorded source', handle: 'Karte 1.110 rule',
        reason: 'Matches card: 1.110', scope: 'card: 1.110' }],
      complete: false, omitted_count: 2, resolved_count: 1, resolved_shown: 0,
      continuation: { resolved: { count: 1, path: '/internal/knowledge/v1/search',
        request: { ...input, schema: 'sara.knowledge-door.before-action.v1', category: 'dev', source_state: 'inactive' } },
      full_text_refs: ['ledger:evt_full'] },
    })
    expect(read).toHaveBeenNthCalledWith(1, expect.objectContaining({
      ...owner, question: input.question, developmentRelevance: { role: input.role, objects: input.objects }, sourceState: 'active',
    }))
    const history = await runWithDatabaseTenantContext(owner, () =>
      readDevelopmentKnowledgeBeforeAction(db, active.continuation!.resolved!.request))
    expect(read).toHaveBeenNthCalledWith(2, expect.objectContaining({ sourceState: 'inactive', question: input.question }))
    expect(history).toMatchObject({ complete: true, continuation: null, resolved_count: 1, resolved_shown: 1,
      records: [{ ref: 'atomic_unit:retired', handle: 'alle/prior-rule', status: 'superseded', lifecycle_notice: true, wording: null }] })
    expect(log).toHaveBeenNthCalledWith(1, expect.stringContaining('"resolved_shown":0,"resolved_count":1,"resolved_named":true'))
    expect(log).toHaveBeenNthCalledWith(2, expect.stringContaining('"explicit_question":true'))
  })

  it('keeps the binding-unrelated, door page and full-record continuations on the same read', async () => {
    const oversized = {
      ref: 'atomic_unit:oversized', label_key: 'dev.rule', development_kind: 'rule',
      development_subject_type: 'dev_card', development_subject_key: '1.110', development_stage: 'structure',
      value: { value: 'Reason enough' }, qualifiers: { fields: {} },
      valid_from: null, valid_until: null, sources: [],
    }
    const page: KnowledgeAtomicReadResult = {
      records: [oversized], revision: 'mixed-continuation-revision', examinedCount: 10, omittedCount: 6,
      developmentPage: { remaining: 2, nextRef: 'atomic_unit:next', oversizedRef: 'atomic_unit:oversized' },
      developmentBindingUnrelated: { count: 3, afterRef: 'development:binding-unrelated' },
      participation: { considered: 0, without_units: 0, unresolved: 0 },
    }
    vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockResolvedValueOnce(page)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const result = await runWithDatabaseTenantContext(owner, () => readDevelopmentKnowledgeBeforeAction(db, input))
    expect(result).toMatchObject({
      records: [{ ref: 'atomic_unit:oversized', wording: null }], complete: false, omitted_count: 6,
      continuation: {
        page: { count: 2, request: { after_ref: 'atomic_unit:next' } },
        binding_unrelated: { count: 3, request: { after_ref: 'development:binding-unrelated' } },
        full_record: { ref: 'atomic_unit:oversized',
          request: { question: '', objects: [{ type: 'object', key: 'atomic_unit:oversized' }] } },
      },
    })
  })

  it('fills successive door pages in F1 order and reports the exact remainder without repeating refs', async () => {
    const { pageDevelopmentCandidates } = await import('../../db/repositories/atomicUnitKnowledge')
    const request = {
      schema: 'sara.knowledge-door.before-action.v1', category: 'dev', role: input.role,
      question: 'Codex Kontingent', objects: [],
    }
    const classify = developmentKnowledgeClassifier(request.question, request.role)
    const pin = { ...candidate, ref: 'atomic_unit:pin', qualifiers: { fields: {
      kind: 'rolenote', rule_key: 'kern-g/pinned', author_kind: 'owner',
    } }, value: { value: `note kern-g pinned von owner pin:\n${'a'.repeat(4_600)}` } }
    const hit = (ref: string, score: number) => ({
      ...candidate, ref: `atomic_unit:${ref}`, score, value: { value: 'b'.repeat(4_600) },
    })
    const ranked = [hit('lower', 2), pin, hit('higher', 10), hit('middle', 4)]
      .map(row => ({ row, relevance: classify(row)! }))
      .sort((left, right) => compareDevelopmentRelevance(left.relevance, right.relevance))
      .map(({ row, relevance }) => ({
        ref: row.ref, label_key: row.label, value: row.value, qualifiers: row.qualifiers,
        development_stage: relevance.stage, development_owner_pin: relevance.ownerPin,
      }))
    const read = vi.spyOn(KnowledgeAtomicReadGateway.prototype, 'read').mockImplementation(async ({ developmentPage }) => {
      const selected = pageDevelopmentCandidates([...ranked, ranked[1]!], developmentPage!)!
      return {
        records: selected.records, developmentPage: selected, revision: 'same-selection',
        examinedCount: ranked.length, omittedCount: 0,
        participation: { considered: 0, without_units: 0, unresolved: 0 },
      }
    })
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const search = (body: unknown) => runWithDatabaseTenantContext(owner, () =>
      readDevelopmentKnowledgeBeforeAction(db, developmentKnowledgeBeforeActionSchema.parse(body)))
    const first = await search(request)
    expect(first).toMatchObject({
      records: [
        { ref: 'atomic_unit:higher', stage: 'text' },
        { ref: 'atomic_unit:middle', stage: 'text' },
      ],
      complete: false, omitted_count: 2,
      continuation: { page: { count: 2, request: { ...request, after_ref: 'atomic_unit:middle' } } },
    })
    if (!first.continuation?.page) throw new Error('Missing door page continuation')
    const second = await search(first.continuation.page.request)
    // The unscoped role pin names no object of the question, so it ends the text matches.
    expect(second).toMatchObject({
      records: [{ ref: 'atomic_unit:lower' }, { ref: 'atomic_unit:pin', stage: 'baseline', owner_pin: true }],
      complete: true, omitted_count: 0, continuation: null,
    })
    expect(read).toHaveBeenNthCalledWith(2, expect.objectContaining({
      developmentPage: expect.objectContaining({ afterRef: 'atomic_unit:middle' }),
    }))
    expect(log).toHaveBeenNthCalledWith(1, expect.stringMatching(/"door_ms":\d+,"budget_hit":true/))
    expect(log).toHaveBeenNthCalledWith(2, expect.stringMatching(/"door_ms":\d+,"budget_hit":false/))
  })

  it('pages unscoped door and Planner Chat reads while retaining the complete ranked selection', async () => {
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', owner.userId)
    const request = {
      schema: 'sara.knowledge-door.before-action.v1', category: 'dev', role: input.role,
      question: 'Shipment status', objects: [],
    }
    const refId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    const subject = refId(300), source = refId(301), noAiSubject = refId(302)
    const units = Array.from({ length: 9 }, (_, index) => {
      const pin = index < 5 || index === 8
      const decision = index === 5
      const slug = `pin-${index}`
      // Distinct assertions survive delivery grouping across structure and text stages.
      const wording = `${pin ? `note kern-g ${slug} von owner pin:\n` : ''}${index} ${'a'.repeat(4_600)}`
      return {
        id: refId(index + 400), subject_object_ref_id: index === 8 ? noAiSubject : subject,
        primary_scope_object_ref_id: subject, label_key: decision ? 'dev.decision' : 'dev.rule',
        unit_type: decision ? 'decision' : 'rule', value_type: 'string',
        sensitivity: 'normal', value_json: { type: 'string', value: wording },
        qualifiers_json: { fields: pin ? { kind: 'rolenote', rule_key: `kern-g/${slug}`, author_kind: 'owner',
          // The third binding must name a topic. A word match alone belongs in the unrelated review.
          ...(index === 0 ? { topics: ['Shipment'] } : index === 1 ? { topics: ['status'] } : {}),
        }
          : index === 6 ? { cards: ['1.110'], paths: ['apps/core/src/feature.ts'] }
            : index === 7 ? {} : { author_kind: 'owner' } },
        assessment: { support_state: 'supported', confirmation_state: 'user_confirmed' },
        exposure_state: 'active', lifecycle_state: 'active', observed_at: '2026-12-07T10:00:00Z',
        development_subject_type: 'dev_topic', development_subject_object_id: subject,
        development_subject_key: decision || index === 6 ? 'Shipment' : index === 1 ? 'Tracking' : 'Rules',
        lexical_score: index === 0 || index === 7 ? 2 : 0,
      }
    })
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      const statement = query.sql
      const requested = (id: string) => query.parameters.some(parameter => Array.isArray(parameter) && parameter.includes(id))
      if (statement.includes('public.knowledge_delivery_revision')) return { rows: [{ gap: null }] }
      if (statement.includes('heads AS MATERIALIZED')) {
        const prefix = statement.includes("u.qualifiers_json #>> '{fields,author_kind}' = 'owner'")
        expect(query.parameters).toContain(owner.tenantId)
        const warm = statement.includes('AND u.id = ANY(')
        // Head selection does not project subject or scoring columns.
        return { rows: units.filter((unit, index) => prefix ? index < 6 || index === 8 : !warm || requested(unit.id))
          .map(({ id, observed_at, exposure_state, assessment }) => ({ id, observed_at, exposure_state, assessment })) }
      }
      if (statement.includes('public.atomic_unit_dev_binding_vocabulary_v1') &&
        !statement.includes('development_knowledge_candidates_v5')) {
        const ids = query.parameters.find(Array.isArray) as string[]
        return { rows: units.filter(unit => ids.includes(unit.id)).map(({ id, lexical_score }) =>
          ({ id, lexical_score, lexical_match: lexical_score > 0, lexical_word_match: lexical_score > 0 })) }
      }
      if (statement.includes('development_knowledge_candidates_v5')) {
        expect(statement).toContain('subject.no_ai_usage = false')
        expect(statement).toContain("subject.visibility_scope IN ('tenant', 'scope')")
        return { rows: units.filter(unit => requested(unit.id)).map(unit => ({
          ...unit, lexical_score: statement.includes('atomic_unit_dev_lexical_counts_v2') ? unit.lexical_score : 0,
          ...(statement.includes('AS topic_pin_header') ? {
            payload_omitted: true, topic_prefix_match: true, topic_wording_length: unit.value_json.value.length,
            topic_pin_header: unit.value_json.value.match(/^note .+? von \S+ pin:/u)?.[0] ?? null, topic_fields: unit.qualifiers_json.fields,
            lexical_match: Boolean(unit.lexical_score), lexical_word_match: Boolean(unit.lexical_score),
          } : {}),
          // The filtered LEFT JOIN removes all three columns from a NoAI subject.
          ...(unit.subject_object_ref_id === noAiSubject ? {
            development_subject_key: null, development_subject_type: null, development_subject_object_id: null,
          } : {}),
        })) }
      }
      if (statement.includes('SELECT u.id, u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id')) {
        return { rows: units.filter(unit => requested(unit.id)) }
      }
      if (statement.includes('matching_words AS MATERIALIZED')) {
        return { rows: units.filter(unit => requested(unit.id)).map(unit => ({ id: unit.id, words: ['shipment'] })) }
      }
      if (statement.includes('FROM atomic_unit_derivation_source')) {
        return { rows: units.filter(unit => requested(unit.id)).map(unit => ({
          kind: 'source', unit_id: unit.id, source_object_ref_id: source, source_version: '1', source_hash: 'aa',
        })) }
      }
      if (statement.startsWith('select distinct "object_type" from "object_ref"')) {
        return { rows: [{ object_type: 'dev_topic' }, { object_type: 'dev_ledger_event' }] }
      }
      if (statement.includes(' AS mail_sent_at')) {
        expect(statement).toContain('ref.no_ai_usage = false')
        return { rows: [
          { id: subject, object_type: 'dev_topic', object_id: subject },
          { id: source, object_type: 'dev_ledger_event', object_id: source },
        ].filter(ref => requested(ref.id)) }
      }
      return { rows: [] }
    } }) as never
    const fixture = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const search = (body: unknown, actor = owner) => runWithDatabaseTenantContext(actor, () =>
      readDevelopmentKnowledgeBeforeAction(fixture, developmentKnowledgeBeforeActionSchema.parse(body)))
    const contentReads = () => statements.filter(query => query.sql.includes('development_knowledge_candidates_v5'))
    const next = (result: Awaited<ReturnType<typeof search>>) => {
      if (!result.continuation?.page) throw new Error('Missing door page continuation')
      return result.continuation.page.request
    }
    try {
      const first = await search(request)
      expect(first.records.map(record => record.ref)).toEqual([0, 5].map(index => `atomic_unit:${units[index]!.id}`))
      expect(first).toMatchObject({
        complete: false, omitted_count: 4,
        continuation: {
          page: { count: 1, uncounted_stages: ['structure', 'text'] },
          binding_unrelated: { count: 3, request: { ...request, after_ref: 'development:binding-unrelated' } },
        },
      })
      expect(first.records[0]).toMatchObject({ handle: 'kern-g/pin-0', reason: 'Matches topic: Shipment', scope: 'role: kern-g' })
      expect(contentReads()).toHaveLength(1)
      expect(contentReads()[0]?.sql).toContain('AS topic_prefix_match')
      const scores = statements.find(query => query.sql.includes('public.atomic_unit_dev_binding_vocabulary_v1'))
      expect(scores?.parameters.filter(Array.isArray)).toEqual([
        [0, 1, 5].map(index => units[index]!.id), units.slice(0, 6).map(unit => unit.id),
      ])
      expect(contentReads()[0]?.sql).not.toContain('AS topic_lexemes')
      expect(statements.some(query => query.sql.includes('AS document(id uuid, lexemes text[])'))).toBe(false)
      expect(contentReads()[0]?.sql).not.toContain('atomic_unit_dev_lexical_counts_v2')
      expect(log).toHaveBeenNthCalledWith(1, expect.stringContaining('"binding_unrelated":3'))

      const second = await search(next(first))
      expect(second.records.map(record => record.ref)).toEqual([1].map(index => `atomic_unit:${units[index]!.id}`))
      expect(second.records.map(record => record.reason)).toEqual(['Matches topic: status'])
      expect(second.continuation?.page).toMatchObject({ count: 0,
        request: { after_ref: `atomic_unit:${units[1]!.id}` }, uncounted_stages: ['structure', 'text'] })

      const third = await search(next(second))
      expect(third).toMatchObject({ records: [
        { ref: `atomic_unit:${units[6]!.id}`, stage: 'structure', reason: 'Matches topic: Shipment' },
        { ref: `atomic_unit:${units[7]!.id}`, stage: 'text', reason: 'Matched words: shipment' },
      ],
        omitted_count: 3, continuation: { binding_unrelated: { count: 3 } } })
      expect(third.continuation?.page).toBeUndefined()

      const unrelated = first.continuation?.binding_unrelated
      if (!unrelated) throw new Error('Missing unrelated binding continuation')
      const review = await search(unrelated.request)
      const reviewEnd = await search(next(review))
      expect([...review.records, ...reviewEnd.records].map(record => record.ref))
        .toEqual([2, 3, 4].map(index => `atomic_unit:${units[index]!.id}`))
      expect(reviewEnd).toMatchObject({ complete: true, omitted_count: 0, continuation: null })

      const unpaged = await runWithDatabaseTenantContext(owner, () => new KnowledgeAtomicReadGateway(fixture).read({
        ...owner, question: request.question, category: 'dev',
        developmentRelevance: { role: request.role, objects: developmentKnowledgeBeforeActionSchema.parse(request).objects },
      }))
      expect([first, second, third].flatMap(result => result.records.map(record => record.ref)))
        .toEqual(unpaged?.records.map(record => record.ref))
      expect(unpaged?.developmentBindingUnrelated?.count).toBe(3)

      const queriesBeforeDenial = statements.length
      await expect(search(request, { ...owner, tenantId: refId(81) })).rejects.toThrow()
      expect(statements).toHaveLength(queriesBeforeDenial)

      for (let index = 0; index < 2_050; index++) units.push({
        ...units[7]!, id: refId(5_000 + index),
        value_json: { type: 'string', value: `shipment ${index} ${'a'.repeat(4_600)}` },
      })
      const { compactChatMemory } = await import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
      const planner = { ...input, question: request.question, role: 'planner', objects: [] }
      const budget = 6_500
      type Read = Awaited<ReturnType<typeof search>>
      const entry = (row: Read['records'][number]): DevelopmentKnowledgeEntry => ({
        ref: row.ref, label: row.label as DevelopmentKnowledgeEntry['label'],
        subject_type: row.subject.type as DevelopmentKnowledgeEntry['subject_type'], subject_key: row.subject.key!,
        wording: row.wording!, handle: row.handle, reason: row.reason, scope: row.scope,
        role_note: row.role_note, author: row.author, author_kind: row.author_kind, author_form: row.author_form,
        valid_from: row.valid_from, valid_until: row.valid_until, source_ref: row.source_ref, lifecycle_state: row.lifecycle_state,
        source_version: row.version,
      })
      const page = { tokens: budget, lineTokens: (row: Read['records'][number]) =>
        estimateTextTokensConservative(`- ${renderDevelopmentKnowledgeLine(entry(row))}\n`) }
      const chatRead = (request: DevelopmentKnowledgeBeforeActionInput, paged: boolean) =>
        runWithDatabaseTenantContext(owner, () => readDevelopmentKnowledgeBeforeAction(fixture, request, undefined, paged ? { page } : {}))
      const prompt = (read: Read) => {
        const matches = [...read.records.map(({ ref, stage }) => ({ ref, stage })),
          ...(read.development_chat_omitted_refs ?? []).map(ref => ({ ref, stage: 'text' }))]
        const compact = compactChatMemory({ rule_representations: {
          dev_knowledge_units: read.records.map(entry), dev_knowledge_matches: matches,
        } }, null, JSON.stringify, undefined, budget)
        const visible = new Set((compact.items as Array<{ ref: string }>).map(({ ref }) => ref))
        return { matching_active: matches.length, missing_refs: matches.filter(({ ref }) => !visible.has(ref)).length,
          stage_of_each_shown: matches.filter(({ ref }) => visible.has(ref)) }
      }
      const completeChat = await chatRead(planner, false)
      const beforeWordPage = statements.length
      const pagedChat = await chatRead(planner, true)
      const before = prompt(completeChat)
      expect(before.matching_active).toBeGreaterThan(2_000)
      expect(before.stage_of_each_shown.map(({ stage }) => stage)).toContain('text')
      expect(prompt(pagedChat)).toEqual(before)
      expect(pagedChat.records.map(({ ref }) => ref)).toEqual(before.stage_of_each_shown.map(({ ref }) => ref))
      expect(pagedChat.continuation?.page).toMatchObject({ count: before.missing_refs,
        request: { after_ref: pagedChat.records.at(-1)?.ref } })
      const wordRead = statements.slice(beforeWordPage).find(({ sql }) => sql.includes('matching_words AS MATERIALIZED'))
      expect(wordRead?.parameters).toContainEqual(
        pagedChat.records.filter(row => row.stage === 'text').map(({ ref }) => ref.slice('atomic_unit:'.length)),
      )
      const named: DevelopmentKnowledgeBeforeActionInput = { ...planner, objects: [{ type: 'topic', key: 'Shipment' }] }
      expect(await chatRead(named, true)).toEqual(await chatRead(named, false))
    } finally {
      await fixture.destroy()
    }
  })

  it('delivers exact decisions and failed attempts across ages, with file matches first', () => {
    const now = Date.parse('2026-12-09T12:00:00Z')
    const record = (ref: string, kind: string, observed_at: string, fields: Record<string, unknown>) => ({
      ref, development_kind: kind, observed_at, qualifiers: { fields },
      development_action_targets: [{ type: 'dev_card', key: '1.110' }],
    })
    const partial = record('partial', 'attempt', '2026-12-09T10:00:00Z', { issue_id: 'issue-1', outcome: 'partial' })
    const failed = record('failed', 'attempt', '2026-12-08T06:00:00Z', { issue_id: 'issue-2', outcome: 'failed' })
    const decision = record('decision', 'decision', '2026-12-09T11:00:00Z', {})
    const records = [failed, decision, partial]
    const first = developmentLotseSelection(records, [], now)

    expect(first.shown).toBe(3)
    expect(first.ordered).toEqual([partial, decision, failed])
    expect(first.ordered.length - first.shown).toBe(0)
    expect(developmentLotseSelection(records, [], Date.parse('2026-12-09T16:00:00Z')).shown).toBe(3)

    const higherRankedAttempt = {
      ...record('older', 'attempt', '2026-12-09T09:00:00Z', { issue_id: 'issue-3', outcome: 'failed' }),
      development_action_targets: [{ type: 'dev_file', key: 'apps/core/src/feature.ts' }],
    }
    const withAnotherAttempt = developmentLotseSelection([...records, higherRankedAttempt], [], now)
    expect(withAnotherAttempt.shown).toBe(4)
    expect(withAnotherAttempt.ordered).toEqual([higherRankedAttempt, partial, decision, failed])
  })

  it('reads admitted subjects and about links, and exposes the exact LOTSE3 remainder', async () => {
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', owner.userId)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-09T00:00:00Z'))
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const card = { id: id(1), type: 'dev_card', key: '1.110' }
    const file = { id: id(2), type: 'dev_file', key: 'apps/core/src/feature.ts' }
    const topic = { id: id(3), type: 'dev_topic', key: 'Other topic' }
    const quietCard = { id: id(6), type: 'dev_card', key: '1.999' }
    const css = { id: id(7), type: 'dev_file', key: 'apps/web/src/features/board/BoardDirectory.module.css' }
    const cssRules = [140, 141, 142, 143, 144]
    const cssDecisions = [145, 146, 147, 148, 149]
    const cssRest = [150, 151, 152, 153, 154, 155]
    const noAi = { id: id(4), type: 'dev_topic', key: null }
    const source = id(5)
    const unit = (
      n: number, anchor: typeof noAi | typeof card | typeof file, labelKey: string, value: string,
      fields: Record<string, unknown>, observedAt = '2026-12-08T23:00:00Z',
    ) => ({
      id: id(n), subject_object_ref_id: anchor.id, primary_scope_object_ref_id: anchor.id,
      label_key: labelKey, unit_type: labelKey === 'dev.issue' ? 'open_question' : 'finding', value_type: 'string',
      sensitivity: 'normal', value_json: { type: 'string', value }, qualifiers_json: { fields },
      assessment: { support_state: 'supported', confirmation_state: 'user_confirmed' },
      exposure_state: 'active', lifecycle_state: 'active', observed_at: observedAt,
      development_subject_type: anchor.type, development_subject_object_id: anchor.id, development_subject_key: anchor.key,
    })
    const unsuccessful = { kind: 'attempt', outcome: 'failed' }
    const relayTexts: Array<[string, Record<string, unknown>?]> = [
      ['TOOLHEALTH'], ['HEALTH-RESULT-NO-PLAN'], ['URTEIL-FEHLT'], ['pushed and READY sent'], ['ready at aabbccddee'],
      ['STOERUNG from pipeline', { kind: 'stoerung', author: 'card-ledger' }],
      ['STOERUNG from assign-package', { kind: 'stoerung', author: 'card-ledger' }],
      ['pushed and delivered'], ['pushed and sent'], ['pushed and confirmed'], ['pushed at ABCDEF0'],
    ]
    const units = [
      ...cssRules.map(n => unit(n, topic, 'dev.rule', `Scope: apps/web/**/*.module.css\n${'x'.repeat(2100)}`,
        { kind: 'rolenote', rule_key: `alle/css-${n}` })),
      ...cssDecisions.map(n => unit(n, css, 'dev.decision', 'y'.repeat(2100), { kind: 'decision' })),
      ...cssRest.map(n => unit(n, css, 'dev.finding', 'z'.repeat(2100), { kind: 'research' })),
      unit(100, card, 'dev.rule', 'S22: Read the current policy', { kind: 'rolenote' }),
      unit(101, topic, 'dev.finding', 'Latest failed attempt', { ...unsuccessful, issue_id: 'issue-1' }),
      unit(102, topic, 'dev.finding', 'S22: An older failed attempt with a higher score', { ...unsuccessful, issue_id: 'issue-1' }, '2026-12-08T12:00:00Z'),
      unit(103, card, 'dev.issue', 'An existing issue', { kind: 'issue', issue_id: 'issue-1' }),
      unit(104, file, 'dev.decision', 'A decision at the display threshold', { kind: 'decision' }),
      unit(105, card, 'dev.decision', '1.999 S22: Decision about another step', { kind: 'decision' }),
      unit(106, noAi, 'dev.finding', 'Protected S22 finding', unsuccessful),
      unit(107, topic, 'dev.finding', 'Unlinked S22 finding mentioning the file in its qualifiers',
        { ...unsuccessful, paths: [file.key] }),
      { ...unit(108, file, 'dev.finding', 'Expired finding', unsuccessful), valid_until: '2026-12-08T23:30:00Z' },
      unit(109, file, 'dev.finding', 'A linked attempt whose issue closed elsewhere', { ...unsuccessful, issue_id: 'issue-2' }),
      unit(110, topic, 'dev.issue', 'Fix for issue-2', { kind: 'fix', issue_id: 'issue-2' }),
      unit(112, file, 'dev.finding', 'An ordinary successful attempt', { kind: 'attempt', outcome: 'worked' }),
      unit(111, quietCard, 'dev.decision', 'Older decision on a second card', { kind: 'decision' }, '2026-12-01T00:00:00Z'),
      ...relayTexts.map(([value, fields = unsuccessful], index) => unit(120 + index, file, 'dev.finding', value, fields)),
      unit(131, file, 'dev.finding', 'Green regression run', { kind: 'attempt', author: 'regression-net', outcome: 'worked' }),
      unit(132, file, 'dev.finding', 'Probe relay', { kind: 'regression', author: 'kern-g' }),
      unit(133, file, 'dev.finding', 'Integration stalled', { kind: 'stoerung', author: 'devmaster' }),
      ...['READY', 'RESULT', 'ONLINE'].map((status, index) =>
        unit(134 + index, file, 'dev.rule', `note kern-g ${status}-note S22: status`, { kind: 'rolenote' })),
    ]
    const links = [101, 102, 106].map(n => ({ unit_id: id(n), object_ref_id: file.id }))
      .concat({ unit_id: id(102), object_ref_id: card.id })
    // The knowledge door stores the pattern as an about link per matching file.
    links.push(...cssRules.map(n => ({ unit_id: id(n), object_ref_id: css.id })))
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      const sql = query.sql
      const requested = (key: string) => query.parameters.some(parameter => Array.isArray(parameter) && parameter.includes(key))
      if (sql.startsWith('select "id", "source_external_id" from "object_ref"')) {
        expect(sql).toContain('"no_ai_usage" =')
        expect(sql).toContain('"visibility_scope" in')
        expect(query.parameters).toEqual(expect.arrayContaining([owner.tenantId, 'dev_file', 'knowledge-door']))
        return { rows: [file, css].filter(ref => query.parameters.includes(ref.key))
          .map(ref => ({ id: ref.id, source_external_id: ref.key })) }
      }
      if (sql.includes('WITH requested AS')) {
        expect(sql).toContain('ref.no_ai_usage = false')
        expect(query.parameters).toContain(owner.tenantId)
        expect(query.parameters.flat()).not.toContain('dev_file')
        return { rows: [card, quietCard].filter(ref => requested(ref.key)) }
      }
      if (sql.includes('SELECT DISTINCT link.unit_id, link.object_ref_id')) {
        expect(query.parameters).toContain('about')
        expect(query.parameters).not.toContain('author')
        return { rows: links.filter(link => requested(link.object_ref_id)) }
      }
      if (sql.includes('development_action_units AS MATERIALIZED')) {
        expect(sql).toContain('policy.no_ai_usage')
        expect(sql).not.toContain('jsonb_array_elements_text')
        expect(query.parameters).toContain(owner.tenantId)
        return { rows: units.filter(row => requested(row.id) || requested(row.subject_object_ref_id) ||
          (row.id === id(110) && requested(file.id))) }
      }
      if (sql.includes('development_knowledge_candidates_v5')) {
        expect(sql).toContain('subject.no_ai_usage = false')
        expect(sql).toContain("subject.visibility_scope IN ('tenant', 'scope')")
        expect(sql).not.toContain('atomic_unit_dev_lexical_counts_v2')
        expect(sql).not.toContain('trigram_candidates AS MATERIALIZED')
        return { rows: units.filter(row => requested(row.id)) }
      }
      if (sql.includes('FROM atomic_unit_derivation_source')) {
        return { rows: units.filter(row => requested(row.id)).map(row => ({
          kind: 'source', unit_id: row.id, source_object_ref_id: source, source_version: '1', source_hash: 'aa',
        })) }
      }
      if (sql.startsWith('select distinct "object_type" from "object_ref"')) {
        return { rows: [card, file, topic, { type: 'dev_ledger_event' }].map(ref => ({ object_type: ref.type })) }
      }
      if (sql.includes(' AS mail_sent_at')) {
        return { rows: [...[card, file, css, topic, quietCard].map(ref => ({ id: ref.id, object_type: ref.type, object_id: ref.id })),
          { id: source, object_type: 'dev_ledger_event', object_id: source }].filter(ref => requested(ref.id)) }
      }
      return { rows: [] }
    } }) as never
    const fixture = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const request = developmentKnowledgeBeforeActionSchema.parse({
      schema: 'sara.knowledge-door.before-action.v1', category: 'dev', role: input.role,
      question: 'This free text should not be ranked', objects: [
        { type: 'card', key: card.key }, { type: 'step', key: 'S22' }, { type: 'file', key: `./${file.key}` },
      ],
    })
    const read = (body: DevelopmentKnowledgeBeforeActionInput, actor = owner) =>
      runWithDatabaseTenantContext(actor, () => readDevelopmentKnowledgeBeforeAction(fixture, body))
    const refs = (indices: number[]) => indices.map(n => `atomic_unit:${id(n)}`)
    try {
      const first = await read(request)
      expect(first.records.map(record => record.ref)).toEqual(refs([100, 104, 102, 101, 103]))
      expect(first).toMatchObject({
        complete: false, omitted_count: 21, resolved_count: 2,
        continuation: {
          resolved: { count: 2, request: { source_state: 'inactive' } },
          page: { count: 19, mechanical_count: 17, path: '/internal/knowledge/v1/search',
            request: { ...request, after_ref: `development:lotse3:${Date.now()}:${refs([103])[0]}` } },
        },
      })
      const rest = await read(first.continuation!.page!.request)
      expect(rest.records.map(record => record.ref).sort())
        .toEqual(refs([105, 112, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136]))
      expect(rest.continuation?.page).toBeUndefined()
      const inactive = await read(first.continuation!.resolved!.request)
      expect(inactive.records.map(record => record.ref).sort()).toEqual(refs([108, 109]))
      const cardOnly = await read({ ...request, objects: [{ type: 'card', key: quietCard.key }] })
      expect(cardOnly.records.map(record => record.ref)).toEqual(refs([111]))
      expect(cardOnly.continuation?.page).toBeUndefined()

      const beforeFile = statements.length
      const fileOnly = await read({ ...request, objects: [{ type: 'file', key: `./${file.key}` }] })
      const fileQueries = statements.slice(beforeFile)
      expect(fileQueries.some(query => query.sql.startsWith('select "id", "source_external_id" from "object_ref"') &&
        query.parameters.includes(file.key))).toBe(true)
      expect(fileQueries.some(query => query.sql.includes('scoped.current_unit_id = ANY(ARRAY(SELECT id FROM visible_units))')))
        .toBe(true)
      expect(fileQueries.some(query => query.sql.includes('WITH requested AS'))).toBe(false)
      expect(fileOnly.records.map(record => record.ref)).toEqual(refs([104, 101, 102]))
      expect(fileOnly).toMatchObject({
        complete: false, omitted_count: 20, resolved_count: 2,
        continuation: { page: { count: 18, mechanical_count: 17 } },
      })
      const fileRest = await read(fileOnly.continuation!.page!.request)
      expect(fileRest.records.map(record => record.ref).sort())
        .toEqual(refs([112, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136]))
      const fileInactive = await read(fileOnly.continuation!.resolved!.request)
      expect(fileInactive.records.map(record => record.ref).sort()).toEqual(refs([108, 109]))

      const cssPage = await read({ ...request, objects: [{ type: 'file', key: css.key }] })
      expect(cssPage.records.map(record => record.ref)).toEqual(refs([...cssRules, ...cssDecisions]))
      expect(cssPage.records.slice(0, cssRules.length).every(record => record.wording?.endsWith('x'.repeat(2100)))).toBe(true)
      expect(cssPage.records.slice(cssRules.length).every(record => record.wording?.endsWith('y'.repeat(2100)))).toBe(true)
      const named = await read({ ...request, objects: [], question: 'Edit ' + css.key })
      expect(named.records).toEqual(cssPage.records)
      expect(cssPage.continuation?.page?.count).toBe(cssRest.length)
      const second = await read(cssPage.continuation!.page!.request)
      const third = await read(second.continuation!.page!.request)
      expect([...second.records, ...third.records].map(record => record.ref)).toEqual(refs(cssRest))
      expect(third.continuation?.page).toBeUndefined()
      expect(fileOnly.records.filter(record => refs(cssRules).includes(record.ref))).toHaveLength(0)

      const beforeDenial = statements.length
      await expect(read(request, { ...owner, tenantId: id(81) })).rejects.toThrow()
      expect(statements).toHaveLength(beforeDenial)
    } finally {
      await fixture.destroy()
    }
  })

  it('rejects a foreign tenant and non-owner or mismatched actors before database access', async () => {
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', owner.userId)
    const nonOwner = { ...owner, userId: '00000000-0000-4000-8000-000000000119' }
    const foreign = { ...owner, tenantId: '00000000-0000-4000-8000-000000000081' }
    const gateway = new KnowledgeAtomicReadGateway(db)
    const read = (scope: typeof owner) => gateway.read({ ...scope, category: 'dev', sourceState: 'active',
      developmentRelevance: { role: 'owner', objects: input.objects }, question: input.question })
    await expect(runWithDatabaseTenantContext(nonOwner, () => read(nonOwner))).resolves.toBeNull()
    await expect(runWithDatabaseTenantContext(foreign, () => read(foreign))).resolves.toBeNull()
    await expect(runWithDatabaseTenantContext(nonOwner, () => read(owner))).resolves.toBeNull()
  })
})
