// A development object page carries no knowledge view and may contain headless observations.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const evidence = vi.hoisted(() => ({ gate: vi.fn(), stored: vi.fn(), predecessors: vi.fn() }))
vi.mock('../../../db/operations/developmentEvidence', () => ({ readDevelopmentEvidence: evidence.gate }))
vi.mock('../../../db/repositories/knowledgeRead', async original => ({
  ...await original<Record<string, unknown>>(), 
  // The predecessors have a read of their own. Everything else read here are the stored values.
  withPointVisibility: async (_: unknown, run: () => Promise<unknown>) => {
    const asked = evidence.predecessors.mock.calls.length
    const answer = await run().catch(() => undefined)
    return evidence.predecessors.mock.calls.length > asked ? answer : evidence.stored()
  },
}))
vi.mock('../../../db/repositories/atomicUnitCurrentResolution', async original => ({
  ...await original<Record<string, unknown>>(), readDirectPredecessors: evidence.predecessors,
}))
vi.mock('../../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: () => true }))

import { recheckDevelopment } from '../runtime/knowledgePage'
import { directReadEvidence, withheldPageCode, withoutRefused, workspaceEvidence } from './readEvidence'
import { directReadFailure } from '../runtime/directReadMarkdown'
import { projectRecordChangeReferenceView, RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'

const finding = '11111111-1111-4111-8111-111111111111'
const rule = '22222222-2222-4222-8222-222222222222'
const sourceA = 'dev_ledger_event:33333333-3333-4333-8333-333333333333'
const sourceB = 'dev_ledger_event:55555555-5555-4555-8555-555555555555'
const subject = '44444444-4444-4444-8444-444444444444'
const at = '2026-12-20T08:00:00.000Z'
const user = { tenantId: 'tenant', workspace: 'workspace', userId: 'user' }
const db = { isTransaction: true } as never

type Unit = { id: string; type: string; label: string; source: string; text: string }
const first: Unit = { id: finding, type: 'dev_topic', label: 'dev.finding', source: sourceA, text: 'observed' }
const second: Unit = { id: rule, type: 'dev_card', label: 'dev.rule', source: sourceB, text: 'ruled' }
const value = (unit: Unit) => ({ type: 'string', value: unit.text })
const qualifiers = (unit: Unit) => ({ schema_id: 'dev.v1', fields: { event_id: unit.source.slice(17), kind: 'note' } })

// The summary form of KnowledgeReadAdapter: one compact claim per row, sources by window label.
function row(unit: Unit, label: string, claim: Record<string, unknown> = {}) {
  return { ref: `atomic_unit:${unit.id}`, source_refs: [label], assertion_json: JSON.stringify({
    section: 'facts', unit_type: 'fact', label_key: unit.label, subject_ref: `${unit.type}:${subject}`,
    value: value(unit), qualifiers: qualifiers(unit), observed_at: at, authority_class: 'source_explicit',
    support_state: 'supported', confirmation_state: 'unreviewed', assessment_available: true,
    lifecycle_state: 'active', lifecycle_at: at, lifecycle_recorded_at: at, lifecycle_transition_type: 'created',
    lifecycle_reason: null, status: 'active', superseding_unit_ref: null, source_state: 'active',
    knowledge_scope: 'development', ...claim }) }
}
type Options = { claim?: Record<string, unknown>; labels?: [string, string]; provenance?: string[]
  source?: Record<string, unknown> }
function capture(options: Options = {}) {
  const [a, b] = options.labels ?? ['S1', 'S2']
  const sources = options.provenance ?? [sourceA, sourceB]
  const table = (ref: string) => ({ source_ref: ref, source_state: 'available', ...options.source })
  return directReadEvidence(JSON.stringify({ result: {
    records: [row(first, a, options.claim), row(second, b)], provenance: { source_refs: sources },
    read_adapter_meta: { query_shape: 'knowledge.object_page', authority: { entity: 'atomic_unit' },
      source_refs: sources, atomic_window: { sources: { S1: table(sourceA), S2: table(sourceB) } } } } }))!
}
const issued = (options?: Options) => capture(options).sourceRefs.filter(ref => ref.startsWith('development:'))

function stored(unit: Unit, over: Record<string, unknown> = {}) {
  return { id: unit.id, subjectRef: `${unit.type}:${subject}`, labelKey: unit.label, unitType: 'fact',
    value: value(unit), qualifiers: qualifiers(unit), observedAt: new Date(at), validFrom: null, validUntil: null,
    state: 'active', effectiveAt: new Date(at), recordedAt: new Date(at), transitionType: 'created',
    reasonCode: null, successor: null, exposure: unit === second ? 'active' : null, contradictionGroup: null,
    supportState: 'supported', confirmationState: 'unreviewed', authorityClass: 'source_explicit',
    evidence: [[unit.source, '1', null]], links: null, ...over }
}
function proofRow(unit: Unit, over: Record<string, unknown> = {}) {
  return { id: unit.id, label: unit.label, kind: unit === second ? 'rule' : 'observation', state: 'active',
    current: unit === second, valid: true, disputed: false, observed: at, recorded: at, support: ['source'],
    targets: null, ...over }
}
function gate(...rows: ReturnType<typeof proofRow>[]) {
  evidence.gate.mockResolvedValue(new Map(rows.map(item => [item.id, item])))
}
const check = (refs: string[]) => recheckDevelopment(db, user, refs)

describe('development object page evidence', () => {
  beforeEach(() => {
    evidence.gate.mockReset()
    evidence.stored.mockReset()
    evidence.predecessors.mockReset().mockResolvedValue(new Map())
    gate(proofRow(first), proofRow(second))
    evidence.stored.mockResolvedValue([stored(first), stored(second)])
  })
  afterEach(() => vi.clearAllMocks())

  it('passes the real originals with one gate read and one value read', async () => {
    const refs = issued()
    expect(refs).toHaveLength(2)
    await expect(check(refs)).resolves.toBe(true)
    expect(evidence.gate).toHaveBeenCalledTimes(1)
    expect(evidence.stored).toHaveBeenCalledTimes(1)
  })

  it('refuses two swapped originals although the set of references is unchanged', async () => {
    await expect(check(issued({ labels: ['S2', 'S1'] }))).resolves.toBe(false)
  })

  it.each([
    ['a page without its own provenance', { provenance: [] }],
    ['an unresolved source label', { labels: ['S9', 'S2'] as [string, string] }],
    ['a claim field that cannot be rechecked', { claim: { unexpected: true } }],
  ])('keeps the strict source path for %s', (_, options) => {
    const refs = capture(options).sourceRefs
    expect(refs).toContain(`atomic_unit:${finding}`)
    expect(refs.some(ref => ref.startsWith('development:') && ref.endsWith(finding))).toBe(false)
  })

  it('treats an empty predecessor list like no list and still checks the original', async () => {
    const refs = issued({ claim: { predecessor_refs: [] } })
    expect(refs).toEqual(issued())
    await expect(check(refs)).resolves.toBe(true)
    evidence.stored.mockResolvedValue([stored(first, { value: { type: 'string', value: 'other' } }), stored(second)])
    await expect(check(refs)).resolves.toBe(false)
  })

  it.each([
    ['a filled list', [`atomic_unit:${rule}`]],
    ['null', null],
    ['a string', ''],
    ['a number', 0],
    ['an object', {}],
    ['an array-like object', { length: 0 }],
  ])('keeps the strict source path for predecessor_refs as %s', (_, predecessor_refs) => {
    const refs = capture({ claim: { predecessor_refs } }).sourceRefs
    expect(refs).toContain(`atomic_unit:${finding}`)
    expect(refs.some(ref => ref.startsWith('development:') && ref.endsWith(finding))).toBe(false)
  })

  describe('filled predecessor list', () => {
    const older = '66666666-6666-4666-8666-666666666666'
    const oldest = '77777777-7777-4777-8777-777777777777'
    const filled = (...ids: string[]) => issued({ claim: { predecessor_refs: ids.map(id => `atomic_unit:${id}`) } })
    const replaced = (id: string) => proofRow({ ...first, id }, { state: 'superseded' })
    // Reads in order: gate, issued values, stored predecessors, predecessor gate.
    function chain(ids: string[], admitted: string[] = ids) {
      evidence.stored.mockResolvedValueOnce([stored(first), stored(second)])
      evidence.predecessors.mockResolvedValueOnce(new Map(ids.length ? [[finding, ids]] : []))
      evidence.gate.mockResolvedValueOnce(new Map([proofRow(first), proofRow(second)].map(item => [item.id, item])))
        .mockResolvedValueOnce(new Map(admitted.map(id => [id, replaced(id)])))
    }

    it('passes the recomputed set in any order with fixed set reads', async () => {
      const refs = filled(older, oldest)
      expect(refs).toHaveLength(2)
      chain([oldest, older])
      await expect(check(refs)).resolves.toBe(true)
      expect(evidence.gate).toHaveBeenCalledTimes(2)
      expect(evidence.stored).toHaveBeenCalledTimes(1)
      expect(evidence.predecessors).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['an invented predecessor', [oldest], [older]],
      ['an omitted predecessor', [older], [older, oldest]],
      ['a list without any stored transition', [older], []],
    ])('refuses %s', async (_, claimed, actual) => {
      const refs = filled(...claimed)
      chain(actual)
      await expect(check(refs)).resolves.toBe(false)
    })

    it('refuses an issue without predecessors beside a newer issue that names them', async () => {
      const [before] = issued(), [after] = filled(older)
      chain([older])
      await expect(check([after!])).resolves.toBe(true)
      // The newer issue makes the set read return the row. That must not vouch for the older issue.
      for (const refs of [[before!, after!], [after!, before!]]) {
        chain([older])
        await expect(check(refs)).resolves.toBe(false)
      }
    })

    it('refuses a predecessor the actor gate no longer admits', async () => {
      const refs = filled(older)
      chain([older], [])
      await expect(check(refs)).resolves.toBe(false)
    })

    // F186: the page leaves out a predecessor the reader may not see. The check must not miss it there.
    it.each([
      ['its only predecessor is hidden', [], [older], []],
      ['one of two predecessors is hidden', [older], [older, oldest], [older]],
    ])('passes an entry when %s', async (_, named, actual, admitted) => {
      const refs = named.length ? filled(...named) : issued()
      chain(actual, admitted)
      await expect(check(refs)).resolves.toBe(true)
      // Visible again, the same page is no longer complete.
      chain(actual)
      await expect(check(refs)).resolves.toBe(false)
    })

    it('still refuses a changed value beside a correct list', async () => {
      const refs = issued({ claim: { predecessor_refs: [`atomic_unit:${older}`],
        value: { type: 'string', value: 'other' } } })
      chain([older])
      await expect(check(refs)).resolves.toBe(false)
    })

    it.each([
      ['a repeated entry', [`atomic_unit:${older}`, `atomic_unit:${older}`]],
      ['the unit itself', [`atomic_unit:${finding}`]],
      ['a foreign reference', [`contact:${older}`]],
    ])('keeps the strict source path for %s', (_, predecessor_refs) => {
      const refs = capture({ claim: { predecessor_refs } }).sourceRefs
      expect(refs).toContain(`atomic_unit:${finding}`)
    })
  })

  describe('invalid predecessor binding of a development row', () => {
    const older = '66666666-6666-4666-8666-666666666666'
    const cases: [string, string[]][] = [
      ['a repeated entry', [`atomic_unit:${older}`, `atomic_unit:${older}`]],
      ['the unit itself', [`atomic_unit:${finding}`]],
      ['an active sibling', [`atomic_unit:${rule}`]],
    ]

    it.each(cases)('refuses a direct read with %s despite an active head', async (_, predecessor_refs) => {
      gate(proofRow(first, { current: true }), proofRow(second))
      const refs = capture({ claim: { predecessor_refs } }).sourceRefs.filter(ref => ref.startsWith('development:'))
      await expect(check(refs)).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
    })

    it.each(cases)('admits nothing from an SDK page with %s', async (_, predecessor_refs) => {
      const sdk = workspaceEvidence()
      const sources = [sourceA, sourceB]
      const table = (ref: string) => ({ source_ref: ref, source_state: 'available' })
      const page = { records: [row(first, 'S1', { predecessor_refs }), row(second, 'S2')],
        provenance: { source_refs: sources }, read_adapter_meta: { query_shape: 'knowledge.object_page',
          authority: { entity: 'atomic_unit' }, atomic_window: { sources: { S1: table(sourceA), S2: table(sourceB) } } } }
      await expect(sdk.admit(page, undefined, async candidate => {
        await check(candidate.sourceRefs.filter(ref => ref.startsWith('development:')))
      })).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
      expect(sdk.sourceRefs.size).toBe(0)
    })
  })

  describe('development row that lost its binding', () => {
    const mail = 'email_message:88888888-8888-4888-8888-888888888888'
    const foreignClaim = { label_key: 'person.role', subject_ref: `contact:${subject}`, knowledge_scope: undefined,
      qualifiers: { schema_id: 'person.v1', fields: {} } }
    function page(records: unknown[], source: Record<string, unknown> = {}) {
      const sources = [sourceA, sourceB, mail]
      const table = (ref: string) => ({ source_ref: ref, source_state: 'available' })
      return { records, provenance: { source_refs: sources }, read_adapter_meta: {
        query_shape: 'knowledge.object_page', authority: { entity: 'atomic_unit' }, source_refs: sources,
        atomic_window: { sources: { S1: { ...table(sourceA), ...source }, S2: table(sourceB), S3: table(mail) } } } }
    }
    async function refuses(records: unknown[], source?: Record<string, unknown>) {
      gate(proofRow(first, { current: true }), proofRow(second))
      const direct = directReadEvidence(JSON.stringify({ result: page(records, source) }))!
      await expect(check(direct.sourceRefs.filter(ref => ref.startsWith('development:'))))
        .rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
      const sdk = workspaceEvidence()
      await expect(sdk.admit(page(records, source), undefined, async candidate => {
        await check(candidate.sourceRefs.filter(ref => ref.startsWith('development:')))
      })).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
      expect(sdk.sourceRefs.size).toBe(0)
      expect(evidence.gate).not.toHaveBeenCalled()
      expect(evidence.stored).not.toHaveBeenCalled()
    }

    it.each([
      ['a changed subject domain', { subject_ref: `contact:${subject}` }],
      ['a removed knowledge scope', { knowledge_scope: undefined }],
      ['a changed knowledge scope', { knowledge_scope: 'workspace' }],
      ['a changed label domain', { label_key: 'person.role' }],
      ['every claim mark changed beside its ledger source', foreignClaim],
    ])('refuses %s despite an active head', async (_, claim) => {
      await refuses([row(first, 'S1', claim), row(second, 'S2')])
    })

    it.each([
      ['a changed source hash', 'S1', { source_hash: 'f'.repeat(64) }],
      ['an unavailable source', 'S1', { source_state: 'no_longer_available' }],
      ['an unknown source alias', 'S9', {}],
      ['a foreign source alias', 'S3', {}],
    ])('refuses %s despite an active head', async (_, label, source) => {
      await refuses([row(first, label, {}), row(second, 'S2')], source)
    })

    it('refuses two disagreeing rows of one unit', async () => {
      await refuses([row(first, 'S1'), row(first, 'S1', { value: { type: 'string', value: 'other' } })])
    })

    it('leaves a foreign domain row on a mixed page to the standard check', async () => {
      const foreign: Unit = { id: '99999999-9999-4999-8999-999999999999', type: 'contact', label: 'person.role',
        source: mail, text: 'dev_ledger_event dev.finding development' }
      gate(proofRow(second))
      evidence.stored.mockResolvedValue([stored(second)])
      const refs = directReadEvidence(JSON.stringify({ result: page([row(foreign, 'S3', foreignClaim),
        row(second, 'S2')]) }))!.sourceRefs
      expect(refs).toContain(`atomic_unit:${foreign.id}`)
      const development = refs.filter(ref => ref.startsWith('development:'))
      expect(development).toHaveLength(1)
      await expect(check(development)).resolves.toBe(true)
    })
  })

  it('binds the source revision when the page issued one', async () => {
    await expect(check(issued({ source: { source_version: '1' } }))).resolves.toBe(true)
    await expect(check(issued({ source: { source_version: '2' } }))).resolves.toBe(false)
  })

  it.each([
    ['text', { value: { type: 'string', value: 'other' } }],
    ['observation time', { observed_at: '2026-12-19T08:00:00.000Z' }],
    ['lifecycle time', { lifecycle_recorded_at: '2026-12-21T08:00:00.000Z' }],
    ['status', { status: 'not_current' }],
    ['label', { label_key: 'dev.rule' }],
    ['subject type', { subject_ref: `dev_card:${subject}` }],
    ['subject', { subject_ref: `dev_topic:${rule}` }],
    ['event', { qualifiers: { schema_id: 'dev.v1', fields: { event_id: rule, kind: 'note' } } }],
  ])('refuses a changed %s', async (_, claim) => {
    await expect(check(issued({ claim }))).resolves.toBe(false)
  })

  it('refuses the unbound reference form', async () => {
    await expect(check([`development:issued:any:${finding}`])).resolves.toBe(false)
  })

  it('refuses revoked actor rights without reading values', async () => {
    const refs = issued()
    evidence.gate.mockResolvedValue(null)
    await expect(check(refs)).resolves.toBe(false)
    expect(evidence.stored).not.toHaveBeenCalled()
  })

  // Changed or missing lineage, NoAI and deletion all remove the unit from the gate's result.
  it('refuses a unit whose lineage no longer proves development origin', async () => {
    gate(proofRow(second))
    await expect(check(issued())).resolves.toBe(false)
  })

  it('still requires an active valid head for a claim that is not a dated observation', async () => {
    gate(proofRow(first), proofRow(second, { current: false }))
    await expect(check(issued())).resolves.toBe(false)
  })

  describe('headless dated decision', () => {
    const decided: Unit = { ...first, label: 'dev.decision' }
    const claim = { label_key: 'dev.decision', unit_type: 'fact', current_validity: 'unconfirmed' }
    beforeEach(() => {
      gate(proofRow(decided, { current: false }), proofRow(second))
      evidence.stored.mockResolvedValue([stored(decided), stored(second)])
    })

    it('passes its bound original beside a current sibling', async () => {
      const refs = issued({ claim })
      expect(refs).toHaveLength(2)
      await expect(check(refs)).resolves.toBe(true)
    })

    it.each([
      ['a changed value', { value: { type: 'string', value: 'other' } }, {}],
      ['a changed source revision', {}, { source_version: '2' }],
    ])('still refuses %s', async (_, change, source) => {
      await expect(check(issued({ claim: { ...claim, ...change }, source }))).resolves.toBe(false)
    })

    it('still refuses revoked rights and lost lineage', async () => {
      const refs = issued({ claim })
      evidence.gate.mockResolvedValue(null)
      await expect(check(refs)).resolves.toBe(false)
      gate(proofRow(second))
      await expect(check(refs)).resolves.toBe(false)
    })

    it('keeps the headless sibling rule strict', async () => {
      gate(proofRow(decided, { current: false }), proofRow(second, { current: false }))
      await expect(check(issued({ claim }))).resolves.toBe(false)
    })

    it('rechecks a searched historical record only under that state', async () => {
      await expect(check([`development:historical_record:clear:${finding}`])).resolves.toBe(true)
      await expect(check([`development:current:clear:${finding}`])).resolves.toBe(false)
    })
  })

  // F177: a card with a replaced entry was withheld as a whole, because the binding did not know its fields.
  describe('entry the page itself shows as replaced', () => {
    const newer: Unit = { id: '66666666-6666-4666-8666-666666666666', type: 'dev_topic', label: 'dev.finding', source: sourceB, text: 'holds now' }
    const later = '2026-12-21T08:00:00.000Z'
    const quote = (over: Record<string, unknown> = {}) => ({ ref: `atomic_unit:${newer.id}`, value: newer.text, observed_at: at, valid_from: null, valid_until: null,
      author: null, hops: 1, sources: [{ source_ref: sourceB, source_state: 'available', role: null, observed_at: at },
        { source_ref: sourceB, source_state: 'available', role: 'supporting', observed_at: at, quote: 'said there' }], ...over })
    const claim = (over: Record<string, unknown> = {}) => ({ status: 'superseded', lifecycle_state: 'superseded', lifecycle_at: later, lifecycle_recorded_at: later,
      lifecycle_transition_type: 'user_correct', superseding_unit_ref: `atomic_unit:${newer.id}`, retired_at: later, retired_recorded_at: later, current: quote(), ...over })
    const old = stored(first, { state: 'superseded', effectiveAt: new Date(later), recordedAt: new Date(later), transitionType: 'user_correct', successor: newer.id })
    const version = (over: Record<string, unknown> = {}) => stored(newer, { evidence: [[sourceB, '1', 'said there']], ...over })
    // Reads in order: issued values, then the quoted versions.
    function answers(quoted: unknown[] = [version()], entry: unknown = old) {
      gate(proofRow(first, { state: 'superseded', successor: newer.id }), proofRow(second), proofRow(newer))
      evidence.stored.mockReset()
      evidence.stored.mockResolvedValueOnce([entry, stored(second)]).mockResolvedValueOnce(quoted)
    }

    it('passes with the newer version as evidence of its own', async () => {
      const refs = issued({ claim: claim() })
      expect(refs).toHaveLength(3)
      expect(refs.filter(ref => ref.startsWith('development:quoted:') && ref.endsWith(newer.id))).toHaveLength(1)
      answers()
      await expect(check(refs)).resolves.toBe(true)
    })

    it.each([
      ['changed words of the newer version', { current: quote({ value: 'other' }) }],
      ['another author', { current: quote({ author: 'owner' }) }],
      ['a changed passage', { current: quote({ sources: [{ source_ref: sourceB, source_state: 'available', quote: 'other' }] }) }],
      ['changed words of the replaced one', { value: { type: 'string', value: 'other' } }],
      ['a replaced entry shown as active', { status: 'active', lifecycle_state: 'active' }],
    ])('refuses %s', async (_, over) => {
      const refs = issued({ claim: claim(over) })
      answers()
      await expect(check(refs)).resolves.toBe(false)
    })

    it('refuses the newer version once the reader may not see it', async () => {
      const refs = issued({ claim: claim() })
      answers()
      gate(proofRow(first, { state: 'superseded', successor: newer.id }), proofRow(second))
      const refused = new Set<string>()
      await expect(recheckDevelopment(db, user, refs, undefined, refused)).resolves.toBe(false)
      expect([...refused]).toEqual([newer.id])
    })

    it.each([
      ['a time that is not the replacement', { retired_at: at }],
      ['a newer version that is not the successor', { current: quote({ ref: `atomic_unit:${rule}` }) }],
      ['no number of steps to the newer version', { current: quote({ hops: undefined }) }],
      ['a number of steps that is none', { current: quote({ hops: 0 }) }],
      ['an unknown field of the newer version', { current: quote({ unexpected: true }) }],
      ['a source that is gone', { current: quote({ sources: [{ source_ref: sourceB, source_state: 'no_longer_available' }] }) }],
      ['a state no check can confirm', { current: undefined, current_state: 'contested', current_reason: 'contradiction_group' }],
    ])('leaves out only the entry with %s', async (_, over) => {
      const refs = issued({ claim: claim(over) })
      expect(refs).toContain(`development:refused:${finding}:binding`)
      const refused = new Set<string>()
      gate(proofRow(second))
      evidence.stored.mockResolvedValue([stored(second)])
      await expect(recheckDevelopment(db, user, refs, undefined, refused)).resolves.toBe(false)
      expect([...refused]).toEqual([finding])
    })

    it('keeps the entry when the reader already withheld the newer version', async () => {
      const refs = issued({ claim: claim({ current: undefined, current_state: 'withheld', current_reason: 'source_or_privacy_admission' }) })
      expect(refs).toHaveLength(2)
      answers()
      await expect(check(refs)).resolves.toBe(true)
    })

    const table = (ref: string) => ({ source_ref: ref, source_state: 'available' })
    const page = (records: unknown[]) => ({ broker_run_id: 'run', result: { records, provenance: { source_refs: [sourceA, sourceB] },
      read_adapter_meta: { query_shape: 'knowledge.object_page', authority: { entity: 'atomic_unit' }, source_refs: [sourceA, sourceB], limitations: ['Kept.'],
        atomic_window: { sources: { S1: table(sourceA), S2: table(sourceB) } } } } })
    const read = (value: unknown) => (value as ReturnType<typeof page>).result

    it('delivers the rest of the page and says how many entries are missing and why', async () => {
      const result = withoutRefused(page([row(first, 'S1', { status: 'retracted' }), row(second, 'S2')]), new Set([finding]))!
      expect(read(result).records).toEqual([row(second, 'S2')])
      expect(JSON.stringify(result)).not.toMatch(/observed"|33333333-3333/)
      expect(read(result).provenance.source_refs).toEqual([sourceB])
      expect(read(result).read_adapter_meta.limitations).toEqual(['Kept.',
        '1 entry of this page left out: 1 withdrawn. Name the number if completeness matters.'])
      evidence.stored.mockResolvedValue([stored(second)])
      gate(proofRow(second))
      await expect(check(directReadEvidence(JSON.stringify(result))!.sourceRefs.filter(ref => ref.startsWith('development:')))).resolves.toBe(true)
    })

    it('keeps a replaced entry marked as replaced when only its newer version is refused', async () => {
      const result = withoutRefused(page([row(first, 'S1', claim()), row(second, 'S2')]), new Set([newer.id]))!
      const shown = JSON.parse((read(result).records[0] as { assertion_json: string }).assertion_json)
      expect(shown).toMatchObject({ status: 'superseded', superseding_unit_ref: `atomic_unit:${newer.id}`, current_state: 'withheld' })
      expect(JSON.stringify(result)).not.toMatch(/holds now|said there/)
      const refs = directReadEvidence(JSON.stringify(result))!.sourceRefs.filter(ref => ref.startsWith('development:'))
      answers()
      await expect(check(refs)).resolves.toBe(true)
    })

    // The rest is only shown when nothing of the refused entry stands beside the records.
    const said: Unit = { ...first, text: 'The refused entry says exactly these words.' }
    const beside = (over: object) => { const made = page([row(said, 'S1'), row(second, 'S2')]); return { ...made, result: { ...made.result, ...over } } }
    it.each([
      ['its identity', { summary: 'See atomic_unit:' + finding }],
      ['its words', { plan_records: [{ note: 'Quoted: ' + said.text }] }],
    ])('withholds the page when %s stands beside the records', (_, over) => {
      expect(withoutRefused(beside(over), new Set([finding]))).toBeUndefined()
    })

    it.each([
      ['another entry says the same', page([row(said, 'S1'), row({ ...second, text: said.text }, 'S2')])],
      ['the locator of a shared event stands beside them', beside({ coverage: { locator: { object_id: sourceA.slice(17) } } })],
    ])('keeps the rest when %s', (_, result) => {
      expect(read(withoutRefused(result, new Set([finding]))!).records).toHaveLength(1)
    })

    it('moves the change references with their rows and drops those of the refused one', () => {
      const task = (n: number) => '7777777' + n + '-7777-4777-8777-777777777777'
      const at = (index: number, n: number) => ({ handle: 'record_task_' + n, kind: 'task', id: task(n), canonical_ref: 'task:' + task(n), names: ['Task ' + n],
        paths: [`/result/records/${index}/task_ref`] })
      const own = { handle: 'record_read_result_9', kind: 'read_result', id: task(9), paths: [''] }
      const made = page([{ ...row(said, 'S1'), task_ref: 'task:' + task(1) }, { ...row(second, 'S2'), task_ref: 'task:' + task(2) }])
      const marked = { ...made, record_change_references: { schema: RECORD_CHANGE_REFERENCES_SCHEMA, bindings: [at(0, 1), at(1, 2), own] } }
      const kept = withoutRefused(marked, new Set([finding]))!
      expect((kept.record_change_references as { bindings: unknown[] }).bindings).toEqual([at(0, 2), own])
      expect(JSON.parse(projectRecordChangeReferenceView(JSON.stringify(kept))).result.records[0].task_ref).toBe('record_task_2')
      expect(JSON.stringify(kept)).not.toMatch(/Task 1|77777771/)
    })

    it('leaves a read of several pages in step, without the refused entry in any of its lists', () => {
      const [a, b] = [page([row(said, 'S1'), row(second, 'S2')]).result, page([row({ ...second, id: subject, text: 'third' }, 'S1')]).result]
      const refs = [finding, rule, subject].map(id => 'atomic_unit:' + id)
      const part = (made: typeof a, sources: string[]) => { const { records, ...rest } = made
        return { ...rest, provenance: { source_refs: sources }, read_adapter_meta: { ...rest.read_adapter_meta, source_refs: sources }, record_count: records.length } }
      const [, ...later] = refs
      const merged = { result: { ...b, records: [...a.records, ...b.records], page_metadata: [part(a, [refs[0]!, refs[1]!, sourceA, sourceB]), part(b, [refs[2]!, sourceA])],
        provenance: { source_refs: [...refs, sourceA, sourceB] } } }
      // The entry on the second page rests on the same event as the refused one of the first page.
      const kept = withoutRefused(merged, new Set([finding]))!.result as typeof merged.result
      expect(kept.records).toHaveLength(2)
      expect(kept.page_metadata.map(item => [item.record_count, item.provenance.source_refs])).toEqual([[1, [refs[1], sourceB]], [1, [refs[2], sourceA]]])
      expect(kept.provenance.source_refs).toEqual([...later, sourceA, sourceB])
      expect(Object.keys(kept.page_metadata[0]!.read_adapter_meta.atomic_window.sources)).toEqual(['S2'])
    })

    it('tells a missing right from an entry that changed and from one no check can confirm', () => {
      const failure = (more: object) => Object.assign(new Error('SDK_SOURCE_NOT_AUTHORIZED'), more)
      const entries = new Set([finding])
      expect([failure({}), failure({ entries }), failure({ entries, unbound: true })].map(withheldPageCode))
        .toEqual([undefined, 'SDK_SOURCE_CHANGED', 'SDK_ENTRY_UNCONFIRMED'])
      expect(directReadFailure({ status: 'error', error_code: 'SDK_SOURCE_CHANGED' })).toMatch(/changed, or could not be confirmed.* Read the page once more/)
      expect(directReadFailure({ status: 'error', error_code: 'SDK_ENTRY_UNCONFIRMED' })).toMatch(/Reading the page again gives the same/)
      expect(directReadFailure({ status: 'error', error_code: 'SDK_SOURCE_NOT_AUTHORIZED' })).toContain('## Read denied')
    })

    it('finds the entry in the list over all stores, whose rows name it only by the read that opens it', () => {
      const line = (id: string) => ({ store: 'development', title: 'Line', read: { domain: 'knowledge', read_mode: 'detail', record_ref: 'atomic_unit:' + id } })
      expect(read(withoutRefused(page([line(finding), line(rule)]), new Set([finding]))!).records).toEqual([line(rule)])
    })

    // Found by the independent review: the check of the rest no longer knows the refused entry.
    it.each([
      ['a refused entry with a row of its own also stands in a row that stays', [finding], { note: { ref: 'atomic_unit:' + finding, value: 'observed' } }],
      ['a second refused entry stands only inside a row that stays', [finding, subject], { note: { ref: 'atomic_unit:' + subject, value: 'inside' } }],
    ])('withholds the page when %s', (_, ids, more) => {
      expect(withoutRefused(page([row(first, 'S1'), { ...row(second, 'S2'), ...more }]), new Set(ids))).toBeUndefined()
    })

    it('keeps an entry that only points to the refused one', () => {
      const pointing = row(second, 'S2', { predecessor_refs: ['atomic_unit:' + finding], superseding_unit_ref: 'atomic_unit:' + finding })
      expect(read(withoutRefused(page([row(first, 'S1'), pointing]), new Set([finding]))!).records).toEqual([pointing])
    })

    it('leaves a result without any refused entry alone', () => {
      expect(withoutRefused(page([row(second, 'S2')]), new Set([finding]))).toBeUndefined()
    })
  })

  it('refuses a unit superseded after it was issued', async () => {
    const refs = issued()
    gate(proofRow(first, { state: 'superseded' }), proofRow(second))
    await expect(check(refs)).resolves.toBe(false)
  })

  it('leaves other knowledge pages with the semantic source check', () => {
    const refs = capture({ claim: { knowledge_scope: undefined, subject_ref: `contact:${subject}` } }).sourceRefs
    expect(refs).toContain(`atomic_unit:${finding}`)
  })
})
