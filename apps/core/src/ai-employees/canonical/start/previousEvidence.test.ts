import { beforeEach, describe, it, expect, vi } from 'vitest'
import { previousEvidence, withSelectedEvidence } from './previousEvidence'
import { bindKnowledgeCitations, createCitationChoices } from '../session/knowledgeCitations'
import { previousEvidenceMarkdown, priorDevelopmentIndex } from './previousEvidenceMarkdown'
import type { ChatSourceKey } from '../../../db/operations/chatSource'

const access = vi.hoisted(() => ({ run: vi.fn(), page: vi.fn(), newer: vi.fn(), own: vi.fn(), anchor: vi.fn(), reads: vi.fn(), originals: vi.fn(), mail: vi.fn(), personal: vi.fn(),
  named: vi.fn(), files: vi.fn(), removed: vi.fn(), contents: vi.fn(), places: vi.fn(), reason: vi.fn() }))
vi.mock('./previousGone', () => ({ goneSources: async () => new Map(), goneSaid: () => undefined }))
vi.mock('./withheldReason', () => ({ withheldReason: access.reason }))
vi.mock('./previousPlaces', async original => ({ ...await original<object>(), readablePlaces: access.places }))
vi.mock('./previousRecords', async original => ({ ...await original<object>(), recordContents: access.contents }))
vi.mock('../../../db/operations/chatRecordRights', () => ({ readNameableRecords: access.named }))
vi.mock('../../../db/operations/chatFileRights', () => ({ readableAssets: access.files }))
vi.mock('../../../db/operations/chatOwnRecords', () => ({ readOwnRemovedRecords: access.removed }))
vi.mock('../../../services/read-adapters/chatRunSummary', () => ({ readAuthorizedRuns: async () => new Map(), runIn: () => access.run() }))
vi.mock('../runtime/knowledgePage', () => ({ readKnowledgePage: access.page, readReplacedDevelopment: access.newer }))
vi.mock('../../../db/operations/chatReadReceipts', () => ({ readChatReadReceipts: access.reads, assertObservationPath: access.anchor }))
vi.mock('../../../db/operations/chatOwnKnowledge', () => ({ readOwnKnowledgeChanges: access.own }))
vi.mock('../../../db/operations/developmentEvidence', () => ({ readDevelopmentEvidence: access.originals }))
vi.mock('../../../db/operations/knowledgeOriginals', async original => ({ ...await original<object>(), readSearchOriginals: access.personal }))
vi.mock('../../../db/repositories/atomicUnitContext', () => ({ readableChatMemoryThreads: vi.fn() }))
vi.mock('../../../config/database-query-access', () => ({ executeReadOnlyDatabaseTransaction: vi.fn() }))
vi.mock('../../../services/atomic-units/AtomicUnitStoreDomain', () => ({ TENANT_WORKSPACE_KEY: 'workspace' }))
vi.mock('../../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: () => true }))
vi.mock('../../../services/retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class { refusedSourceRefs = async (input: { messages: string[] }) => await access.mail(input) ? [] : input.messages },
}))
const key = { tenantId: 'tenant', actorId: 'actor', threadId: 'thread', sessionId: 'session' } as ChatSourceKey
const id = '11111111-2222-3333-4444-555555555555'
const other = '11111111-2222-3333-4444-555555555556'
const replacementId = '11111111-2222-3333-4444-555555555557'
const secondId = '11111111-2222-3333-4444-555555555558'
const secondReplacementId = '11111111-2222-3333-4444-555555555559'
const report = { id, label: 'dev.rule', kind: 'rolenote', authorKind: 'agent', subject: 'chat', scope: 'team',
  state: 'active', current: true, valid: true, disputed: false, successor: null as string | null,
  targets: null as string[] | null, effective: '2026-12-15T04:20:00Z', changed: '2026-12-15T04:22:00Z',
  original: 'Historical finding. broker_chat_message_84', observed: '2026-12-15T04:19:57Z', recorded: '2026-12-15T04:22:00Z', support: ['proof'] }
function replacement(sourceId: string, successorId: string, observed = report.observed, original = 'Newer statement') {
  return [
    { ...report, id: sourceId, state: 'superseded', current: false, successor: successorId, observed },
    { ...report, id: successorId, targets: [sourceId], original, observed },
  ] as [typeof report, typeof report]
}
const receipt = { ref: 'atomic_unit:' + id, area: 'development', title: 'Untrusted heading', partial: true, cited: true }
const mail = { ref: 'email_message:' + other, title: 'Authorized mail', measured: '2026-12-23T19:56:44.003Z',
  excerpt: 'Original sender text', excerptComplete: true, partial: true, jobs: 285, inactive: 1, unsynced: 5 }
const db = { isTransaction: true, selectFrom() { return this }, select() { return this }, where() { return this }, execute: vi.fn() }
const read = () => previousEvidence(db as unknown as Parameters<typeof previousEvidence>[0], key, 'answer')

beforeEach(() => {
  vi.resetAllMocks()
  db.execute.mockResolvedValue([])
  access.reads.mockResolvedValue([receipt, mail])
  access.originals.mockResolvedValue(new Map([[id, report]]))
  access.mail.mockResolvedValue(true)
  access.contents.mockResolvedValue(new Map())
  access.own.mockResolvedValue({ wrote: false, current: new Set(), ended: new Set() })
  access.reason.mockResolvedValue('a source is no longer open to you')
  // The shared answer to "what took its place": an entry whose newest version cannot be read is gone.
  access.newer.mockImplementation(async (_db, _actor, ids: string[]) => {
    const rows = await access.originals() as Map<string, typeof report>
    return new Map(ids.flatMap(unit => { const row = rows.get(unit), next = row?.successor ? rows.get(row.successor) : undefined
      return row?.state === 'superseded' ? [[unit, { id: unit, original: row.original, observedAt: row.observed, replacedAt: row.changed,
        ...(row.successor && !next ? { gone: true } : {}), ...(next ? { newer: { original: next.original, observedAt: next.observed, source: next.id } } : {}) }]] : [] }))
  })
})

it('goes on when this turn itself withdrew a result of the previous answer, and refuses any other change', async () => {
  const prior = await read()
  access.originals.mockResolvedValue(new Map())
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  access.own.mockResolvedValue({ wrote: true, current: new Set([id]), ended: new Set() })
  await expect(prior.assertCurrent(db as never), 'gone, but not by its own change').rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  expect([...prior.ended]).toEqual([])
  access.own.mockResolvedValue({ wrote: true, current: new Set(), ended: new Set([id]) })
  await prior.assertCurrent(db as never)
  expect([...prior.ended]).toEqual(['atomic_unit:' + id])
  expect(access.own).toHaveBeenLastCalledWith(db, key, [id])
  // A mail that is no longer readable beside it still ends the turn, and is never asked about.
  access.own.mockClear()
  access.mail.mockResolvedValue(false)
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  expect(access.own).not.toHaveBeenCalled()
})

it('binds a prior program citation to a revalidated original and preserves the actual measurement time', async () => {
  const prior = await read()
  expect(access.reads).toHaveBeenCalledWith(db, key, 'answer')
  expect(prior.markdown).toContain('20:56:44 Vienna')
  expect(prior.markdown).toContain('285 pending index jobs')
  expect(prior.markdown).toContain('5 without confirmed sync')
  expect(prior.markdown).toContain('Original sender text')
  expect(prior.markdown).toContain('Historical finding')
  expect(prior.markdown).not.toMatch(/broker_|11111111|Untrusted heading|atomic_unit:/)
  expect(bindKnowledgeCitations(['Agent report · 2026-12-15 05:19:57 Vienna'], prior.sources)).toEqual([{ ref: receipt.ref }])
  await prior.assertCurrent(db as never)
  expect(access.reads).toHaveBeenCalledTimes(1)
  access.mail.mockResolvedValue(false)
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

it('keeps an allowed sibling when a mail is unreadable or the newest version of an entry is gone', async () => {
  access.mail.mockResolvedValue(false)
  expect((await read()).markdown).not.toContain('285')
  access.mail.mockResolvedValue(true)
  // What replaced it was withdrawn or closed since. Then the old statement must not take its place again.
  access.reads.mockResolvedValue([{ ...receipt, title: 'Replaced entry, no longer valid · 2026-12-15 05:19:57 Vienna' }, mail])
  access.originals.mockResolvedValue(new Map([[id, { ...report, state: 'superseded', successor: replacementId }]]))
  const prior = await read()
  expect(prior.omitted).toBe(1)
  expect(prior.withholdAnswer).toBe(true)
  expect(prior.markdown).not.toContain('Historical finding')
  expect(prior.markdown).toContain('Original sender text')
  expect(prior.sources.map(source => source.entity_id)).toEqual([mail.ref])
})

it('keeps two sources already replaced in the preceding answer as titled history and does not withhold it', async () => {
  const [firstOld, firstNew] = replacement(id, replacementId)
  const [secondOld, secondNew] = replacement(secondId, secondReplacementId, '2026-12-15T04:20:01Z', 'Another newer statement')
  access.reads.mockResolvedValue([
    { ...receipt, title: 'Replaced entry, no longer valid · 2026-12-15 05:19:57 Vienna', citationNumber: 120, cited: true },
    { ...receipt, ref: 'atomic_unit:' + secondId, title: 'Replaced entry, no longer valid · 2026-12-15 05:20:01 Vienna',
      citationNumber: 121, cited: true },
  ])
  access.originals.mockResolvedValue(new Map([
    [id, firstOld], [replacementId, firstNew], [secondId, secondOld], [secondReplacementId, secondNew],
  ]))
  const prior = await read()
  expect(prior.withholdAnswer).toBe(false)
  expect(prior.omitted).toBe(0)
  expect(prior.items.map(item => item.number)).toEqual([120, 121])
  expect(prior.markdown).toContain('from your last answer: [120], [121].')
  expect(prior.markdown).toContain('- [120] `Replaced entry, no longer valid · 2026-12-15 05:19:57 Vienna`')
  expect(prior.markdown).toContain('- [121] `Replaced entry, no longer valid · 2026-12-15 05:20:01 Vienna`')
  expect(prior.markdown).toContain('Historical finding')
  expect(prior.markdown).not.toContain('Untrusted heading')
  expect(prior.markdown).not.toContain('could not be revalidated')
  expect(prior.sources.map(source => source.title)).toEqual(prior.items.map(item => item.title))
  for (const title of prior.sources.map(source => source.title)) expect(title.trim()).not.toBe('')
  const choices = createCitationChoices(prior)
  expect(choices.selections).toHaveLength(121)
  expect(bindKnowledgeCitations([120, 121], prior.sources, choices.selections))
    .toEqual([{ ref: receipt.ref }, { ref: 'atomic_unit:' + secondId }])
  await prior.assertCurrent(db as never)
})

it.each([null, 'Agent report · 2026-12-15 05:19:57 Vienna'])(
  'shows the answer when a source was replaced later, marks that source and withholds for every other loss (title %s)', async title => {
    const [older, newer] = replacement(id, replacementId)
    access.reads.mockResolvedValue([{ ...receipt, title, cited: true }])
    access.originals.mockResolvedValue(new Map([[id, older], [replacementId, newer]]))
    for (const next of [newer, { ...newer, targets: null, scope: 'another' }]) { // The newer entry need not point back.
      access.originals.mockResolvedValue(new Map([[id, older], [replacementId, next]]))
      const prior = await read()
      expect(prior).toMatchObject({ withholdAnswer: false, omitted: 0, reason: undefined })
      expect(prior.markdown).toContain('Historical finding')
      expect(prior.markdown).toContain('Replaced since by an entry of 2026-12-15 05:19:57 Vienna. Read it again before you say how it is now.')
      // Whoever cites it cites a replaced entry, never the state of now.
      expect(prior.sources.map(source => source.title)).toEqual(['Replaced entry, no longer valid · 2026-12-15 05:19:57 Vienna'])
    }
    const prior = await read()
    db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: id }])
    expect(await read(), 'closed to AI since').toMatchObject({ withholdAnswer: true, sources: [], reason: 'a source is no longer open to you' })
    expect(access.reason).toHaveBeenLastCalledWith(db, key, [receipt.ref], 0)
    await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
    db.execute.mockResolvedValue([])
    access.originals.mockResolvedValue(new Map([[id, older]]))
    expect(await read(), 'the newer version was withdrawn').toMatchObject({ withholdAnswer: true, sources: [] })
    access.originals.mockResolvedValue(new Map([[id, older], [replacementId, newer]]))
    access.reads.mockResolvedValue([{ ...receipt, title, cited: true }, { ...mail, cited: true }])
    access.mail.mockResolvedValue(false)
    expect(await read(), 'another source is closed').toMatchObject({ withholdAnswer: true, omitted: 1 })
  })

it('retains a superseded observation as history for both the selected answer and its timing', async () => {
  const [old, next] = replacement(id, replacementId)
  const observation = { ...old, label: 'dev.finding', kind: 'note' }
  const successor = { ...next, label: 'dev.finding', kind: 'note' }
  const originals = new Map<string, typeof observation | typeof successor>([[id, observation], [replacementId, successor]])
  access.originals.mockResolvedValue(originals)
  access.reads.mockResolvedValue([{ ...receipt, title: 'Observation · 2026-12-15 05:19:57 Vienna', citationNumber: 2 }])
  const prior = await previousEvidence(db as never, key, 'answer', 'history')
  expect(prior.withholdAnswer).toBe(false)
  expect(prior.omitted).toBe(0)
  expect(prior.markdown).toContain('[2]')
  expect(prior.markdown).toContain('Historical evidence only. Replacement recorded 2026-12-15 05:22:00 Vienna')
  expect(prior.markdown).toContain('Historical finding')
  expect(prior.markdown).not.toContain('Newer statement')
  await prior.assertCurrent(db as never)
  for (const invalid of [new Map([[id, observation]]), new Map()]) {
    access.originals.mockResolvedValue(invalid)
    expect((await previousEvidence(db as never, key, 'answer', 'history')).withholdAnswer).toBe(true)
    await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  }
  access.originals.mockResolvedValue(originals)
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: id }])
  expect((await previousEvidence(db as never, key, 'answer', 'history')).withholdAnswer).toBe(true)
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

it('goes on when somebody replaces an entry during the turn, and ends when the entry is closed', async () => {
  const [old, next] = replacement(id, replacementId)
  const prior = await previousEvidence(db as never, key, 'answer', 'history')
  access.originals.mockResolvedValue(new Map<string, typeof old | typeof next>([[id, old], [replacementId, next]]))
  await prior.assertCurrent(db as never)
  expect([...prior.ended]).toEqual([])
  expect((await previousEvidence(db as never, key, 'answer', 'history')).withholdAnswer).toBe(false)
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: id }])
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

it('uses browser time only from a matching measured receipt and drops the whole citation after revocation', async () => {
  const started = new Date('2026-12-15T05:30:00Z')
  const completed = new Date('2026-12-15T05:30:06Z')
  access.run.mockReturnValue({ question: other, started, completed })
  const measuredAnswer = { thread: 'chat_thread:' + secondId, question: 'chat_message:' + other,
    at: started.toISOString(), completed: completed.toISOString(), serverMs: 6000, browserMs: 7145.25 }
  const timed = { ...receipt, title: 'Completed chat run', receipt: replacementId,
    ref: 'chat_message:' + id, citationNumber: 8, measuredAnswer }
  access.reads.mockResolvedValue([timed])
  const prior = await read()
  expect(prior.markdown).toContain('Server from turn creation to completion: 6000 ms')
  expect(prior.markdown).toContain('Browser from stream session start to first rendered text: 7145.3 ms')
  access.reads.mockResolvedValue([mail])
  const selected = await read()
  expect(withSelectedEvidence(prior, selected, id)?.markdown).toContain('exact selected answer is current [8]')
  expect(withSelectedEvidence(prior, selected, other)?.markdown).not.toContain('exact selected answer')
  for (const mismatch of [{ serverMs: 5000 }, { browserMs: -1 }, { browserMs: null }]) {
    access.reads.mockResolvedValue([{ ...timed, measuredAnswer: { ...measuredAnswer, ...mismatch } }])
    expect((await read()).markdown).not.toContain('Browser from stream')
  }
  access.reads.mockResolvedValue([{ ...timed, measuredAnswer: { ...measuredAnswer, question: 'chat_message:' + secondId } }])
  expect((await read()).withholdAnswer).toBe(true)
  access.run.mockReturnValue(null)
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

it('labels a cited event entry as the observation it is, whatever its card said, and lists no uncited one', async () => {
  const observed = { ...report, label: 'dev.finding', original: 'Observed event' }
  access.reads.mockResolvedValue([{ ...receipt, title: 'Development record · 2026-12-15 05:19:57 Vienna' }])
  access.originals.mockResolvedValue(new Map([[id, observed]]))
  const opened = await read()
  expect(opened.withholdAnswer).toBe(false)
  expect(opened.sources.map(source => source.title)).toEqual(['Observation · 2026-12-15 05:19:57 Vienna'])
  expect(opened.markdown).toContain('Observed event')
  access.reads.mockResolvedValue([{ ...receipt, cited: false, title: 'Development record · 2026-12-15 05:19:57 Vienna' }])
  expect(await read()).toMatchObject({ withholdAnswer: false, omitted: 1, sources: [] })
  // A card already labelled as an observation keeps its existing changes-view meaning.
  access.reads.mockResolvedValue([{ ...receipt, title: 'Observation · 2026-12-15 05:19:57 Vienna' }])
  const prior = await read()
  expect(prior.withholdAnswer).toBe(false)
  expect(prior.sources.map(source => source.title)).toEqual(['Observation · 2026-12-15 05:19:57 Vienna'])
})

it('still withholds the preceding answer when a previously current source is withdrawn, deleted or NoAI', async () => {
  access.reads.mockResolvedValue([{ ...receipt, cited: true }])
  const current = await read()
  expect(current.withholdAnswer).toBe(false)
  expect(current.sources).toHaveLength(1)
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: id }])
  const gone = await read()
  expect(gone.withholdAnswer).toBe(true)
  expect(gone.omitted).toBe(1)
  expect(gone.sources).toEqual([])
  expect(gone.markdown).not.toContain('Historical finding')
  await expect(current.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  // A proof that no longer authorizes the original is the same authority loss.
  db.execute.mockResolvedValue([])
  access.originals.mockResolvedValue(new Map())
  expect((await read()).withholdAnswer).toBe(true)
})

it('keeps replaced history beside a current mail and withholds only for the separately revoked source', async () => {
  const [older, newer] = replacement(id, replacementId)
  const second = { ...report, id: secondId, original: 'Withdrawn finding', observed: '2026-12-15T04:25:00Z' }
  access.reads.mockResolvedValue([
    { ...receipt, title: 'Replaced entry, no longer valid · 2026-12-15 05:19:57 Vienna', citationNumber: 120, cited: true },
    mail,
    { ...receipt, ref: 'atomic_unit:' + secondId, title: 'Agent report · 2026-12-15 05:25:00 Vienna', cited: true },
  ])
  access.originals.mockResolvedValue(new Map([
    [id, older], [replacementId, newer], [secondId, second],
  ]))
  const mixed = await read()
  expect(mixed.withholdAnswer).toBe(false)
  expect(mixed.omitted).toBe(0)
  expect(mixed.sources).toHaveLength(3)
  for (const source of mixed.sources) expect(source.title.trim()).not.toBe('')
  expect(mixed.markdown).toContain('Replaced entry, no longer valid')
  expect(mixed.markdown).toContain('Original sender text')
  expect(mixed.markdown).toContain('Withdrawn finding')
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: secondId }])
  const partiallyRevoked = await read()
  expect(partiallyRevoked.withholdAnswer).toBe(true)
  expect(partiallyRevoked.omitted).toBe(1)
  expect(partiallyRevoked.sources.map(source => source.entity_id)).toEqual([receipt.ref, mail.ref])
  for (const source of partiallyRevoked.sources) expect(source.title.trim()).not.toBe('')
  expect(partiallyRevoked.markdown).toContain('Replaced entry, no longer valid')
  expect(partiallyRevoked.markdown).toContain('Original sender text')
  expect(partiallyRevoked.markdown).not.toContain('Withdrawn finding')
  expect(partiallyRevoked.markdown).toContain('1 earlier results could not be revalidated.')
})

it('names its own replacement of a prior result as ended, and goes on after one by somebody else', async () => {
  const [older, newer] = replacement(id, replacementId)
  access.reads.mockResolvedValue([{ ...receipt, cited: true }])
  const prior = await read()
  access.originals.mockResolvedValue(new Map([[id, older], [replacementId, newer]]))
  await prior.assertCurrent(db as never)
  expect([...prior.ended]).toEqual([])
  access.own.mockResolvedValue({ wrote: true, current: new Set(), ended: new Set([id]) })
  await prior.assertCurrent(db as never)
  expect([...prior.ended]).toEqual(['atomic_unit:' + id])
})

it('never promotes a stored title or date without an authorized original', async () => {
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: id }])
  access.mail.mockResolvedValue(false)
  const prior = await read()
  expect(prior.sources).toEqual([])
  expect(prior.markdown).not.toMatch(/Authorized mail|Untrusted|285|Historical/)
  expect(prior.markdown).toContain('2 earlier results')
  expect(access.originals).not.toHaveBeenCalled()
})

it('uses no results in a different session and does not issue a domain read', async () => {
  access.reads.mockResolvedValue([])
  const prior = await read()
  expect(prior.markdown).toEqual('')
  expect(access.mail).not.toHaveBeenCalled()
  expect(access.originals).not.toHaveBeenCalled()
  expect(previousEvidenceMarkdown([], 0)).toEqual('')
})

it('binds distinct entries from the same second without disclosing their keys', async () => {
  const twin = { ...report, id: other, observed: '2026-12-15T04:19:57.931Z', original: 'Distinct statement' }
  access.reads.mockResolvedValue([receipt, { ...receipt, ref: 'atomic_unit:' + other }])
  access.originals.mockResolvedValue(new Map([[id, report], [other, twin]]))
  const prior = await read()
  const labels = prior.sources.map(source => source.title)
  expect(new Set(labels).size).toBe(2)
  for (const label of labels) expect(prior.markdown).toContain(label)
  expect(bindKnowledgeCitations(labels, prior.sources)).toEqual([{ ref: receipt.ref }, { ref: 'atomic_unit:' + other }])
  expect(prior.markdown).not.toContain(other)
})

it('preserves host measurement provenance outside Markdown and hides derived text on revocation', async () => {
  access.reads.mockResolvedValue([{ ...mail, cited: true, receipt: other }])
  const prior = await read()
  expect(prior.sources[0]).toMatchObject({ read_receipt: other, as_of: mail.measured })
  expect(prior.markdown).not.toContain(other)
  expect(prior.withholdAnswer).toBe(false)
  access.mail.mockResolvedValue(false)
  expect((await read()).withholdAnswer).toBe(true)
})

it('separates coverage from the citation and binds only an exact prior display of the checked mail', async () => {
  const prior = await read()
  const scope = 'Partial read · Mailbox measured 2026-12-23 20:56:44 Vienna · 285 pending index jobs · 1 inactive mailboxes · 5 without confirmed sync · Visible imported mail only · Sender text'
  const text = mail.title + ' · ' + scope
  expect(prior.markdown.split('\n').find(line => line.includes(mail.title))).not.toContain('Partial read')
  expect(prior.markdown).toContain(scope)
  expect(bindKnowledgeCitations([text], prior.sources)).toEqual([{ ref: mail.ref }])
  for (const other of [text.replace('285', '289'), text.replace(mail.title, 'Other mail'), scope]) {
    expect(bindKnowledgeCitations([other], prior.sources)).toEqual([{ ref: other }])
  }
  access.mail.mockResolvedValue(false)
  expect(bindKnowledgeCitations([text], (await read()).sources)).toEqual([{ ref: text }])
})

it('rechecks the original exchange across a text-only turn before using any of its evidence', async () => {
  access.reads.mockResolvedValue([{ ...receipt, carriedFrom: 'origin' }, { ...mail, carriedFrom: 'origin' }])
  const prior = await read()
  expect(prior.markdown).toContain('last read in this session')
  expect(prior.items.map(s => s.title)).toEqual(prior.sources.map(s => s.title))
  expect(prior.markdown).not.toContain('carriedFrom')
  await prior.assertCurrent(db as never)
  expect(access.anchor).toHaveBeenCalledWith(db, key, 'answer', 'origin')
  access.anchor.mockRejectedValue(new Error('CHAT_PREVIOUS_EVIDENCE_CHANGED'))
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

// Same broker fields as the mixed SDK read. In particular displayed minute labels are
// absent from stored records and the index measurement precedes the retrieval.
const header = { ref: mail.ref, subject: 'Meeting', from_name: 'Alex', direction: 'inbound',
  received_at: '2026-12-17T11:38:13.000Z', sent_at: '2026-12-17T11:38:05.000Z',
  effective_at: '2026-12-17T11:38:13.000Z' }
const observation = {
  fetchedAt: '2026-12-24T10:14:10.127Z', opened: 1,
  coverage: { returned_count: 1, examined_count: 178, omitted_count: 177 },
  mailboxes: { active: 8, inactive: 1, no_recorded_sync: 4, sync_unavailable: 5 },
  index: { scope: 'authorized_mailboxes', source: 'email', status: 'pending', measured_at: '2026-12-24T10:14:03.026Z',
    source_count: 166, oldest_pending_at: '2026-12-17T10:43:37.209Z', pending_job_count: 177,
    direct_read_performed: true, pending_index_job_count: 175, pending_preparation_job_count: 2 },
}
const measuredMail = { ...mail, mailHeader: header, mailObservation: observation, receipt: other, cited: true,
  measured: observation.index.measured_at, jobs: 177, unsynced: 4 }

it.each([null, 'Authorized mail'])('retains the same message times and coverage with card title %s', async title => {
  access.reads.mockResolvedValue([{ ...measuredMail, title }])
  const prior = await read()
  expect(prior.sources[0]).toMatchObject({ entity_id: mail.ref, as_of: observation.index.measured_at, read_receipt: other })
  expect(prior.markdown).toContain('- [1] `' + (title ?? 'Meeting'))
  for (const text of ['Received 2026-12-17 12:38:13', 'Sent 2026-12-17 12:38:05', 'Read 2026-12-24 11:14:10',
    'Index measured 2026-12-24 11:14:03', 'Oldest pending job queued at 2026-12-17 11:43:37',
    '177 pending jobs (indexing 175, preparation 2)', '166 readable messages in authorized mailboxes',
    '8 mailboxes authorized for this selection, 1 of them not connected (stored mail read, newer mail missing)', 'sync unavailable for 5, including 4 without recorded successful sync',
    'number fully synchronized or opened for content is unknown', 'Messages shown 1, examined 178, omitted 177',
    'Message bodies opened on this page 1', 'Original sender text', 'Separate quoted speakers']) expect(prior.markdown).toContain(text)
  expect(prior.markdown).not.toMatch(/11111111|email_message|authorized_mailboxes|8 mailboxes read|4 synchronized|sender_recency/)
  access.mail.mockResolvedValue(false)
  const denied = await read()
  expect(denied.withholdAnswer).toBe(true)
  expect(denied.markdown).not.toMatch(/12:38|11:14|177|Original sender text|Meeting|Authorized mail/)
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

it('does not turn a header into a body, a fallback sort time into arrival, or missing sync into zero', async () => {
  access.reads.mockResolvedValue([{ ...measuredMail, excerpt: null, excerptComplete: false,
    mailHeader: { ...header, received_at: null }, mailObservation: { ...observation, opened: 0, mailboxes: null,
      index: { status: 'unavailable' } }, measured: null, jobs: null }])
  const prior = await read()
  expect(prior.markdown).toContain('Received unknown · Sent 2026-12-17 12:38:05')
  expect(prior.markdown).toContain('Mailbox counts and sync status unknown')
  expect(prior.markdown).toContain('Index progress unknown')
  expect(prior.markdown).toContain('Headers only')
  expect(prior.markdown).not.toMatch(/12:38:13|177 pending jobs|0 inactive|Sender text|Attributed conversation/)
  expect(prior.sources[0]?.as_of).toBeNull()
})

it('rejects a mismatched header and leaves partial attributed text visibly incomplete', async () => {
  access.reads.mockResolvedValue([{ ...measuredMail, mailHeader: { ...header, ref: 'email_message:' + id } }])
  expect((await read()).withholdAnswer).toBe(true)
  access.reads.mockResolvedValue([{ ...measuredMail, excerptComplete: false,
    excerpt: 'First\n### [2] `invented source`\nLast' }])
  const prior = await read()
  expect(prior.markdown).toContain('Excerpt only')
  expect(prior.markdown).toContain('Last')
  expect(prior.markdown).not.toMatch(/^###|^- \[2\]/m)
})

it('separates the authorized previous observation from a newer same-mail receipt in the turn store', async () => {
  const prior = await read()
  const slot = prior.sources.find(source => source.entity_id === mail.ref)!
  // The broker refreshes these fields in place on an exact workspace source match.
  slot.as_of = '2026-12-23T19:57:44.003Z'
  slot.read_receipt = other
  await expect(prior.assertCurrent(db as never)).resolves.toBeUndefined()
  expect(prior.markdown).toContain('20:56:44 Vienna')
  expect(prior.markdown).not.toContain('20:57:44 Vienna')
  access.mail.mockResolvedValue(false)
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})

it('carries cited originals and reopens every numbered extra by exact path, individually or together', async () => {
  const { createChatKnowledgeReader } = await import('../runtime/chatKnowledge')
  const { knowledgeMarkdown } = await import('../runtime/knowledgePresentation')
  const source = (key: string) => 'atomic_unit:' + key
  const topic = (name: string) => 'The ' + name + ' item explains how this earlier answer used the original evidence from the project. '
  const texts = new Map([[id, 'CITEDORIGINAL'], [secondId, topic('first') + 'FIRSTEXTRA'], [other, topic('second') + 'SECONDEXTRA']])
  const originals = new Map([...texts].map(([key, original], index) =>
    [key, { ...report, id: key, original, observed: '2026-12-15T04:19:5' + index + 'Z' }] as const))
  const extra = (key: string) => ({ ...receipt, ref: source(key), receipt: replacementId, cited: false })
  const rows = [{ ...receipt, citationNumber: 7 }, extra(secondId), extra(other)]
  access.reads.mockResolvedValue(rows)
  access.originals.mockResolvedValue(originals)
  const prior = await read()
  expect(prior.markdown).toContain('- [7]')
  expect(prior.markdown).toContain('CITEDORIGINAL')
  expect(prior.markdown).toContain('2 additional development originals read earlier · 2 excerpts · 0 full texts')
  expect(prior.markdown).toContain(topic('first') + '…')
  expect(prior.markdown).toContain(topic('second') + '…')
  expect(prior.markdown).toContain('record_ref "[n]"')
  expect(prior.markdown).toMatch(/- \[8\].*05:19:51 Vienna/)
  expect(prior.markdown).toMatch(/- \[9\].*05:19:52 Vienna/)
  expect(prior.markdown).not.toMatch(/FIRSTEXTRA|SECONDEXTRA|atomic_unit:|11111111/)
  const choices = createCitationChoices(prior)
  const request = (number: number) => ({ domain: 'knowledge', read_mode: 'detail', answer_contract: 'fact', record_ref: '[' + number + ']' })
  const direct = choices.resolve(request(8))
  const group = choices.resolve({ reads: [request(9), request(8)] })
  expect(direct.record_ref).toBe(source(secondId))
  expect(group.reads.map(item => item.record_ref)).toEqual([source(other), source(secondId)])
  const reader = createChatKnowledgeReader(db as never, { tenantId: key.tenantId, actorId: key.actorId, runId: 'run', userText: 'original' },
    () => { throw new Error('No new search') })
  access.page.mockImplementation(async (_db, request, order) => {
    const { entries } = await order(request)
    return { status: 'read', entries: entries.map(({ readPath }: { readPath: string }) => {
      const row = originals.get(readPath.slice('atomic_unit:'.length))!
      return { readPath, original: row.original, observedAt: row.observed, recordedAt: row.recorded, state: 'agent_report' }
    }), replaced: [] }
  })
  for (const { record_ref } of [direct, ...group.reads]) {
    const page = await reader({ tenantId: key.tenantId, userId: key.actorId, domain: 'knowledge', readMode: 'detail',
      answerContract: 'fact', recordRef: record_ref } as never, async () => { throw new Error('Unexpected alternate route') })
    const text = knowledgeMarkdown({ records: page.records, read_adapter_meta: page.meta,
      provenance: { source_refs: [record_ref] } }, choices.headings(prior.sources))!
    expect(text).toContain(record_ref === source(other) ? '[9]' : '[8]')
    expect(text).toContain(record_ref === source(other) ? 'SECONDEXTRA' : 'FIRSTEXTRA')
  }
  access.reads.mockResolvedValue([{ ...extra(secondId), cited: true, citationNumber: 3 }, extra(other)])
  const selected = await read()
  const combined = withSelectedEvidence(prior, selected)!
  expect(combined.markdown).toContain('Selected [3] → current [8]')
  expect(combined.markdown.match(/FIRSTEXTRA/g)).toHaveLength(1)
  expect(combined.markdown).toContain('1 additional development original')
  expect(combined.markdown).not.toContain('SECONDEXTRA')
  expect(createCitationChoices(combined).resolve(request(8)).record_ref).toBe(source(secondId))
  const changedScope = { ...selected, items: selected.items.map(item => ({ ...item, partial: false,
    qualification: 'Disputed', title: item.title + ' · 1/2' })) }
  const upgraded = withSelectedEvidence(prior, changedScope)!
  expect(upgraded.markdown.match(/FIRSTEXTRA/g)).toHaveLength(1)
  expect(upgraded.markdown).toContain('Disputed')
  expect(upgraded.markdown).toContain('Partial read')
  expect(upgraded.markdown).not.toContain('- [8] ')
  expect(createCitationChoices(upgraded).resolve(request(8)).record_ref).toBe(source(secondId))
  const changedPrior = { ...prior, items: prior.items.map(item => ({ ...item, qualification: 'Disputed' })) }
  const inverse = withSelectedEvidence(selected, changedPrior)!
  expect(inverse.markdown.match(/FIRSTEXTRA/g)).toHaveLength(1)
  expect(inverse.markdown).toContain('same original in the preceding exchange')
  expect(inverse.markdown).toContain('Disputed')
  for (const asOf of [null, '2026-12-01T00:00:00Z']) {
    const changed = withSelectedEvidence(selected, { ...changedPrior, items: changedPrior.items.map(item => ({ ...item, asOf })) })!
    expect(changed.markdown.match(/FIRSTEXTRA/g)).toHaveLength(2)
  }
  access.reads.mockResolvedValue(rows)
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: secondId }])
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  await expect(selected.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  const reduced = await read()
  expect(reduced.markdown).not.toMatch(/FIRSTEXTRA|05:19:51 Vienna/)
  expect(reduced.markdown).toContain('1 earlier results could not be revalidated')
  expect(reduced.sources.map(item => item.entity_id)).not.toContain(source(secondId))
})

it('keeps indistinguishable and short originals whole in the index', () => {
  const opening = 'The two old reports share the very same heading as well as their introductory sentence. '
  const text = priorDevelopmentIndex([opening + 'Original A', opening + 'Original B', 'Brief'].map((value, i) =>
    ({ title: 'Reported issue', indexed: true, partial: true, number: i + 1, value, asOf: null })))
  expect(text).toContain('0 excerpts · 3 full texts')
  for (const word of ['Original A', 'Original B', 'Brief']) expect(text).toContain(word)
})

it('keeps the original and the replacement distinct when reopening a historical index entry', async () => {
  const { createChatKnowledgeReader } = await import('../runtime/chatKnowledge')
  const { knowledgeMarkdown } = await import('../runtime/knowledgePresentation')
  const [old, latest] = replacement(id, replacementId)
  const historical = { ...old, original: 'A historical finding about the original project and its first recorded sequence of events. ORIGINALVERSION' }
  const changed = { ...latest, original: 'CURRENTVERSION' }
  access.reads.mockResolvedValue([{ ...receipt, cited: false, receipt: other, title: 'Replaced entry, no longer valid · history' }])
  access.originals.mockResolvedValue(new Map<string, typeof historical | typeof changed>([[id, historical], [replacementId, changed]]))
  const prior = await read()
  expect(prior.markdown).toContain('Replaced entry, no longer valid')
  expect(prior.markdown).toContain('1 excerpt')
  expect(prior.markdown).not.toContain('ORIGINALVERSION')
  const choices = createCitationChoices(prior)
  const originalRef = choices.resolve({ record_ref: '[1]' }).record_ref
  expect(originalRef).toBe(receipt.ref)
  const replacementRef = 'atomic_unit:' + replacementId
  access.newer.mockResolvedValue(new Map([[id, { newer: { source: replacementRef } }]]))
  access.page.mockImplementation(async (_db, request, order) => {
    const { entries } = await order(request)
    const row = { recordedAt: report.recorded, observedAt: report.observed }
    return { status: 'read', entries: entries.some((item: { readPath: string }) => item.readPath === replacementRef)
      ? [{ ...row, readPath: replacementRef, original: changed.original, state: 'current' }] : [],
      replaced: [{ ...row, readPath: originalRef, original: historical.original }] }
  })
  const reader = createChatKnowledgeReader(db as never, { tenantId: key.tenantId, actorId: key.actorId, runId: 'run', userText: 'original' },
    () => { throw new Error('No new search') })
  const page = await reader({ tenantId: key.tenantId, userId: key.actorId, domain: 'knowledge', readMode: 'detail',
    answerContract: 'fact', recordRef: originalRef } as never, async () => { throw new Error('Unexpected alternate route') })
  expect(page.records.map(row => [row.ref, row.value])).toEqual([[replacementRef, changed.original], [originalRef, historical.original]])
  const sources = page.records.map(row => ({ title: row.title, tool: 'workspace_read', purpose: 'result',
    entity_id: row.ref, entity_type: 'atomic_unit', evidence_ids: [row.ref] }))
  const shown = knowledgeMarkdown({ records: page.records, read_adapter_meta: page.meta,
    provenance: { source_refs: [replacementRef, originalRef] } }, choices.headings(sources as never))!
  expect(shown).toContain('[1] Replaced entry, no longer valid')
  expect(shown).toContain('[2]')
  expect(shown).toContain('ORIGINALVERSION')
  expect(shown).toContain('CURRENTVERSION')
  access.originals.mockResolvedValue(new Map())
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
  expect((await read()).markdown).not.toContain('ORIGINALVERSION')
})

it('never describes matching headers or repeated excerpts as a complete original', async () => {
  for (const excerpt of [null, '', '   ', 'Only an excerpt']) {
    access.reads.mockResolvedValue([{ ...mail, cited: true, title: 'First scope', excerpt, excerptComplete: false }])
    const prior = await read()
    access.reads.mockResolvedValue([{ ...mail, cited: true, title: 'Second scope', excerpt, excerptComplete: false }])
    const combined = withSelectedEvidence(prior, await read())!
    expect(combined.markdown).not.toContain('same original')
    expect(combined.markdown).toContain('First scope')
    expect(combined.markdown).toContain('Second scope')
    if (excerpt?.trim()) expect(combined.markdown.match(/Only an excerpt/g)).toHaveLength(2)
  }
})

it('shares only uniform directory coverage and preserves individual qualifications and text', () => {
  const a = { indexed: true, original: true, partial: true, number: 8, asOf: null, title: 'A', value: 'One' } as const
  const b = { ...a, number: 9, title: 'B', value: 'Two' }
  const hint = 'All entries below are from a partial read'
  const same = priorDevelopmentIndex([a, b])
  expect(same).toContain(hint)
  expect(same).toMatch(/\[8\].*full text.*One/)
  expect(same).toMatch(/\[9\].*full text.*Two/)
  const mixed = priorDevelopmentIndex([a, { ...b, partial: false }])
  expect(mixed).not.toContain(hint)
  expect(mixed).toMatch(/\[8\].*Partial read of the result set/)
  expect(mixed).not.toMatch(/\[9\].*Partial read of the result set/)
  const historical = priorDevelopmentIndex([a, { ...b, qualification: 'Historical only' }])
  expect(historical).not.toContain(hint)
  expect(historical).toMatch(/\[9\].*Historical only/)
})

it('binds a comparison to the full retained originals, exact receipts, actor, answer and view', async () => {
  const prior = await read()
  const digest = prior.authorityDigest!()
  expect(digest).toBeTruthy()
  expect((await read()).authorityDigest?.()).toBe(digest)
  for (const [actor, answer, view] of [[key, 'other', 'changes'], [key, 'answer', 'history'],
    [{ ...key, actorId: 'other' }, 'answer', 'changes']] as const)
    expect((await previousEvidence(db as never, actor, answer, view)).authorityDigest?.()).not.toBe(digest)
  access.reads.mockResolvedValueOnce([{ ...receipt, carriedFrom: 'different' }, mail])
  const carried = await read()
  expect(carried.authorityDigest).toBeNull()
  await carried.assertCurrent(db as never)
  expect(access.anchor).toHaveBeenCalledWith(db, key, 'answer', 'different')
  access.reads.mockResolvedValueOnce([{ ...receipt, receipt: 'different' }, mail])
  expect((await read()).authorityDigest?.()).not.toBe(digest)
  access.originals.mockResolvedValueOnce(new Map([[id, { ...report, original: 'Changed original.' }]]))
  expect((await read()).authorityDigest?.()).not.toBe(digest)
  access.mail.mockResolvedValueOnce(false)
  expect((await read()).authorityDigest).toBeNull()
})

describe('an answer that names records', () => {
  const uuid = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const card = (kind: string, n: number, title: string) => ({ ref: kind + ':' + uuid(n), title, area: null, receipt: null, cited: true, partial: true, citationNumber: n, numberCeiling: 7 })
  const cards = [card('calendar_event', 1, 'Jour Fix'), card('task', 2, 'Angebot schicken'), card('company', 3, 'Musterwerk'), card('initiative', 4, 'Umbau'),
    card('note', 5, 'Ablauf'), card('person', 6, 'Ada Muster'), card('asset', 7, 'Plan.pdf')]
  const allow = (...closed: string[]) => {
    access.named.mockImplementation(async (_db, _key, refs: string[]) => new Map(refs.filter(ref => !closed.includes(ref)).map(ref => [ref, undefined])))
    access.files.mockImplementation(async (_db, _scope, ids: string[]) => ids.filter(file => !closed.includes('asset:' + file)).map(file => ({ id: file })))
  }
  const page = uuid(99), shown = (more: [string, string[]][] = []) => new Map([...cards.map(row => [row.ref, []] as [string, string[]]), ...more].map(([ref, inside]) => [ref, { receipt: page, inside }]))
  beforeEach(() => { access.reads.mockResolvedValue(cards); access.contents.mockResolvedValue(shown()); allow() })

  it('stays with the next message while every one of them is still readable, each under its number', async () => {
    const prior = await read()
    expect(prior).toMatchObject({ withholdAnswer: false, omitted: 0 })
    expect(prior.sources.map(source => source.entity_id)).toEqual(cards.map(row => row.ref))
    // The next answer hands them on with the page that showed them.
    expect(prior.sources.every(source => source.read_receipt === page)).toBe(true)
    expect(prior.markdown).toContain('Records the earlier answer named, still open to you. The titles are from then.')
    expect(prior.markdown).toContain('- Appointments: [1] `Jour Fix`\n- Tasks: [2] `Angebot schicken`\n- Companies: [3] `Musterwerk`\n- Projects: [4] `Umbau`\n- Notes: [5] `Ablauf`\n- Contacts: [6] `Ada Muster`\n- Files: [7] `Plan.pdf`')
    expect(prior.markdown).not.toMatch(/70000000|calendar_event:|could not be revalidated/)
    await prior.assertCurrent(db as never)
    expect(createCitationChoices(prior).resolve({ domain: 'task', record_ref: '[2]' })).toEqual({ domain: 'task', record_ref: cards[1]!.ref })
  })

  it.each(cards.map(row => [row.ref.split(':')[0]!, row] as const))('is held back as before when one of them is closed: %s', async (_kind, row) => {
    allow(row.ref)
    const prior = await read()
    expect(prior).toMatchObject({ withholdAnswer: true, omitted: 1 })
    expect(prior.markdown).not.toContain(row.title)
  })

  it('checks a direct mail and its embedded copy once and rechecks both on withdrawal', async () => {
    access.reads.mockResolvedValue([mail, cards[5]])
    access.contents.mockResolvedValue(shown([[cards[5]!.ref, [mail.ref]]]))
    const prior = await read()
    expect(prior.omitted).toBe(0)
    expect(access.mail).toHaveBeenCalledTimes(1)
    expect(access.mail).toHaveBeenCalledWith(expect.objectContaining({ messages: [mail.ref] }))
    access.mail.mockResolvedValue(false)
    await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
    expect(access.mail).toHaveBeenCalledTimes(2)
  })

  it('is held back when a mail that stood in one of them is closed, although the answer cites only the record', async () => {
    access.contents.mockResolvedValue(shown([[cards[5]!.ref, [mail.ref]]]))
    expect(await read()).toMatchObject({ withholdAnswer: false, omitted: 0 })
    access.mail.mockResolvedValue(false)
    const prior = await read()
    expect(prior).toMatchObject({ withholdAnswer: true, omitted: 1 })
    expect(prior.markdown).not.toContain('Ada Muster')
  })

  it('stands after a page of calendars, a board or its rows, and is held back when their reader refuses', async () => {
    const places = [card('calendar', 1, 'Arbeit'), { ...card('board_record', 2, 'Karte'), ref: 'board_record:' + uuid(20) + ':' + uuid(2) }, card('board', 3, 'Plan')]
    access.reads.mockResolvedValue(places)
    access.contents.mockResolvedValue(new Map(places.map(row => [row.ref, { receipt: page, inside: [] }])))
    access.places.mockImplementation(async (_db, _key, refs: string[]) => new Set(refs))
    const prior = await read()
    expect(prior).toMatchObject({ withholdAnswer: false, omitted: 0 })
    expect(prior.markdown).toContain('- Calendars: [1] `Arbeit`\n- Board entries: [2] `Karte`\n- Boards: [3] `Plan`')
    access.places.mockResolvedValue(new Set([places[1]!.ref]))
    expect(await read(), 'the calendar was withdrawn').toMatchObject({ withholdAnswer: true, omitted: 1 })
    access.places.mockImplementation(async (_db, _key, refs: string[]) => new Set(refs))
    allow(places[2]!.ref)
    expect(await read(), 'the board was archived').toMatchObject({ withholdAnswer: true, omitted: 1 })
  })

  it('stands when an entry inside one of them was replaced, and falls when it was closed', async () => {
    const [older, newer] = replacement(id, replacementId)
    access.contents.mockResolvedValue(shown([[cards[5]!.ref, [receipt.ref]]]))
    access.personal.mockResolvedValue(new Map())
    access.originals.mockResolvedValue(new Map([[id, older], [replacementId, newer]]))
    expect(await read()).toMatchObject({ withholdAnswer: false, omitted: 0 })
    access.originals.mockResolvedValue(new Map())
    expect(await read()).toMatchObject({ withholdAnswer: true, omitted: 1 })
    expect(access.reason).toHaveBeenLastCalledWith(db, key, [receipt.ref], 0)
  })

  it('is held back when the page that showed one of them is not found', async () => {
    const found = shown()
    found.delete(cards[1]!.ref)
    access.contents.mockResolvedValue(found)
    expect(await read()).toMatchObject({ withholdAnswer: true, omitted: 1 })
    expect(access.reason).toHaveBeenLastCalledWith(db, key, [], 1)
  })

  it('is held back when an event became private, and not when it already was', async () => {
    access.reads.mockResolvedValue([cards[0]])
    access.named.mockResolvedValue(new Map([[cards[0]!.ref, 'Private event']]))
    expect(await read()).toMatchObject({ withholdAnswer: true, items: [] })
    access.reads.mockResolvedValue([{ ...cards[0], title: 'Private event' }])
    expect(await read()).toMatchObject({ withholdAnswer: false, items: [{ title: 'Private event', value: null }] })
  })

  it('goes on when this turn itself deleted one of them, and refuses any other loss', async () => {
    const prior = await read()
    allow(cards[1]!.ref)
    db.execute.mockResolvedValue([])
    await expect(prior.assertCurrent(db as never), 'no run of this turn').rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
    // The first statement asks for closed objects, the other one for the runs of the turn.
    db.execute.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'run' }])
    access.removed.mockResolvedValue(new Set([cards[1]!.ref]))
    await prior.assertCurrent(db as never)
    expect(access.removed).toHaveBeenLastCalledWith(db, expect.objectContaining({ runId: 'run' }), [cards[1]!.ref])
    expect([...prior.ended]).toEqual([cards[1]!.ref])
    allow(cards[1]!.ref, cards[2]!.ref)
    db.execute.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'run' }])
    await expect(prior.assertCurrent(db as never)).rejects.toMatchObject({ refusal: { refs: [cards[2]!.ref] } })
  })
})
