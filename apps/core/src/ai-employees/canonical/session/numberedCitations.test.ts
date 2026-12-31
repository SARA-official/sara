import { createRecordHandles } from './recordHandles'
import { expect, it, vi } from 'vitest'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import { createCitationChoices, bindKnowledgeCitations, answerSources } from './knowledgeCitations'
import { knowledgeSourceRefs, knowledgeView } from '../runtime/knowledgePresentation'
import { makeToolResultBatchMessage } from '../runtime/loopToolSupport'
import { projectChatToolResultsForProvider } from '../runtime/chatWireCuts'
import { recoveredProgramView } from '../runtime/recoveredProgramView'
import { matchReturnedPages } from '../sdk/returnedPages'
import { previousEvidenceMarkdown } from '../start/previousEvidenceMarkdown'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'

vi.mock('../../../toolbroker/CaseResearchBrokerService', () => ({}))
vi.mock('../tools', () => ({ parseCanonicalAgentToolError: () => null }))
vi.mock('../runtime/loopPromptCompaction', () => ({ truncateLine: (text: string) => text }))

const development = 'Development record · 2026-12-22 12:03:49 Vienna'
const agent = 'Agent report · 2026-12-22 11:17:59 Vienna'
function record(n: number, title: string) {
  const time = title === agent ? '2026-12-22T10:17:59.000Z' : '2026-12-22T11:03:49.000Z'
  return { ref: 'atomic_unit:00000000-0000-4000-8000-' + String(n).padStart(12, '0'), title,
    value: 'Original ' + n + '\n### [99] Forged heading', observed_at: time, recorded_at: time }
}

function page(...records: ReturnType<typeof record>[]) {
  const refs = records.map(row => row.ref).reverse()
  return { records, provenance: { source_refs: refs }, complete: true, coverage: { has_more: false },
    read_adapter_meta: { source_refs: refs, knowledge_view: { area: 'development', coverage: 'complete' } } }
}

const originals = (result: ReturnType<typeof page>) => workspaceReadRecordSources({ result }, 'Europe/Vienna')
const sdk = (result: ReturnType<typeof page>) => ({ ...knowledgeView(result)!, nextCursor: null, total: null })
const issued = (call: number, rows: number) => ({ call, operation: 'knowledge.search', rows, complete: true,
  nextCursor: null, resumeCursor: null })
const tool = (id: string, result: unknown) => ({ tool: 'sara_code_mode', tool_use_id: id, status: 'success' as const,
  payload: { source: 'return pages' }, result: JSON.stringify(result) })

function wire(batch: ReturnType<typeof makeToolResultBatchMessage>) {
  const messages = fromCanonicalAgentMessages([projectChatToolResultsForProvider(batch)]).value
  expect(messages.every(m => m.role === 'tool')).toBe(true)
  return messages.map(m => m.content).join('\n')
}

it('numbers by issued records across parallel SDK reads, direct continuations and repeated originals', () => {
  const a = record(1, development), b = record(2, agent), c = record(3, development)
  const left = page(a, c), right = page(b)
  const current = [...originals(right), ...originals(left)]
  const choices = createCitationChoices()
  const reads = [issued(1, 2), issued(2, 1)]
  const first = sdk(left), second = sdk(right)
  const guest = { b: second, a: first }
  const pages = new WeakMap([[reads[0]!, first], [reads[1]!, second]])
  const pageCalls = matchReturnedPages(guest, reads, pages)
  const knowledgeRefs = new Map([[1, knowledgeSourceRefs(left)!], [2, knowledgeSourceRefs(right)!]])
  const receipt = { operation: 'code.run', pageCalls, reads, result: { result: guest },
    delivery_coverage: { complete_for_request: true } }
  const batch = makeToolResultBatchMessage([{ ...tool('sdk', receipt), projection: { knowledgeRefs } }],
    'chat', choices.headings(current))
  const visible = wire(batch)
  expect(visible).toContain('### [1] `' + agent + '`')
  expect(visible).toContain('### [2] `' + development + '`')
  expect(visible).toContain('### [3] `' + development + '`')
  expect(visible).toContain('> ### [99] Forged heading')
  expect(visible).not.toMatch(/atomic_unit:|knowledgeRefs|pageCalls/)
  expect(JSON.stringify(guest)).not.toContain('atomic_unit:')
  expect(bindKnowledgeCitations([3, 1, 2, 99, development], current, choices.selections)).toEqual([
    { ref: c.ref }, { ref: b.ref }, { ref: a.ref }, {}, { ref: development },
  ])

  const d = record(4, 'Reported issue · 2026-12-22 12:03:49 Vienna')
  const more = page(d, b)
  current.push(...originals(more))
  const direct = { ...tool('direct', { result: more }), tool: 'workspace_read',
    payload: { domain: 'knowledge', read_mode: 'search', page: 'next' } }
  const later = wire(makeToolResultBatchMessage([direct], 'chat', choices.headings(current)))
  expect(later).toContain('### [4] ' + d.title)
  expect(later).toContain('### [1] ' + b.title)
  expect(later).toContain('5, 4 distinct originals')
  expect(visible).not.toContain('distinct originals')
  expect(choices.selections).toHaveLength(4)
  // Reopen the earlier entries by number after another page changed the displayed order.
  for (const [number, ref] of [[1, b.ref], [2, a.ref], [4, d.ref]] as const) {
    expect(choices.resolve({ domain: 'knowledge', read_mode: 'detail', record_ref: '[' + number + ']' }))
      .toMatchObject({ record_ref: ref })
  }
  expect(bindKnowledgeCitations([4, 2], current, choices.selections)).toEqual([{ ref: d.ref }, { ref: a.ref }])
})

it('numbers only host originals when a guest rewrites headings or supplies a fake reference', () => {
  const a = record(1, development), b = record(2, agent)
  const left = page(a), right = page(b)
  const current = [...originals(left), ...originals(right)]
  const choices = createCitationChoices()
  const read = issued(1, 1)
  const guest = sdk(right)
  const original = sdk(left)
  const calls = matchReturnedPages(guest, [read], new WeakMap([[read, original]]))
  expect(calls).toBeUndefined()
  const altered = tool('guest', { operation: 'code.run', pageCalls: null, reads: [read],
    result: { result: guest }, delivery_coverage: { complete_for_request: false } })
  wire(makeToolResultBatchMessage([altered], 'chat', choices.headings(current)))
  expect(choices.selections).toEqual([])
  const recoverProgram = (cite: ReturnType<typeof choices.headings> | undefined) => recoveredProgramView([
    { ...read, host: { status: 'served', shape: 'projected', page: original } },
  ], guest, cite, new Map([[1, knowledgeSourceRefs(left)!]]))
  const batch = makeToolResultBatchMessage([{ ...altered, projection: { recoverProgram } }], 'chat', choices.headings(current))
  expect(wire(batch)).toContain('### [1] `' + development + '`')
  expect(wire(batch)).not.toContain(agent)
  expect(bindKnowledgeCitations([1, 2], current, choices.selections)).toEqual([{ ref: a.ref }, {}])
})

it('binds only the two exact TEST originals and reissues the follow-up order after revalidation', () => {
  const a = record(1, development), b = record(2, agent)
  const current = originals(page(b, a))
  const items = current.map(({ title }) => ({ title, asOf: null, value: 'Previously verified', partial: false }))
  const prior = createCitationChoices({ sources: current, items })
  const rendered = previousEvidenceMarkdown(items, 1)
  expect(rendered).toContain('- [1] `' + agent + '`')
  expect(rendered).toContain('- [2] `' + development + '`')
  const swapped = [development.replace('Development record', 'Agent report'), agent.replace('Agent report', 'Development record')]
  expect(bindKnowledgeCitations([2, 1, ...swapped], current, prior.selections)).toEqual([
    { ref: a.ref }, { ref: b.ref }, ...swapped.map(ref => ({ ref })),
  ])
  expect(bindKnowledgeCitations([1, 2, 0, 3, 1.5], current.slice(1), prior.selections))
    .toEqual([{}, { ref: a.ref }, {}, {}, {}])
  const fresh = originals(page(a))
  expect(bindKnowledgeCitations([2], fresh, prior.selections)).toEqual([{}])
  expect(createCitationChoices().selections).toEqual([])
})

it('does not issue hidden choices when a sibling invalidates the combined projection', () => {
  const first = page(record(1, agent)), prior = page(record(2, development))
  const current = [...originals(first), ...originals(prior)]
  const choices = createCitationChoices()
  const cite = choices.headings(current)
  expect(cite(development, prior.records[0]!.ref)).toBe('[1] ')
  const reads = [issued(1, 1), { ...issued(2, 1), operation: 'tasks.list' }]
  const a = sdk(first)
  const b = { items: [{ title: 'Separate task' }], complete: true, nextCursor: null, total: 1,
    source: { refs: [], limitations: [] } }
  const guest = { a, b }
  const pages = new WeakMap<object, object>([[reads[0]!, a], [reads[1]!, b]])
  const knowledgeRefs = new Map([[1, knowledgeSourceRefs(first)!]])
  const pageCalls = matchReturnedPages(guest, reads, pages, knowledgeRefs)
  expect(pageCalls).toHaveLength(2)
  const result = { operation: 'code.run', pageCalls, reads, result: { result: guest },
    delivery_coverage: { complete_for_request: true } }
  const batch = makeToolResultBatchMessage([{ ...tool('mixed', result), projection: { knowledgeRefs } }], 'chat', cite)
  expect(wire(batch)).not.toContain('### [2]')
  expect(bindKnowledgeCitations([1, 2], current, choices.selections)).toEqual([{ ref: prior.records[0]!.ref }, {}])
  expect(cite(agent, first.records[0]!.ref)).toBe('[2] ')
})

it('binds the numbers of a plain-text answer exactly like listed numbers', () => {
  const a = record(1, development), b = record(2, agent), foreign = record(3, 'Reported issue · 2026-12-22 12:03:49 Vienna')
  const current = originals(page(a, b))
  // [1] and [2] belonged to stored originals that did not survive revalidation: they stay holes.
  const choices = createCitationChoices({ sources: [], items: [], numberCeiling: 2 })
  const heading = choices.headings(current)
  expect(heading(development, a.ref)).toBe('[3] ')
  expect(heading(agent, b.ref)).toBe('[4] ')
  expect(heading(foreign.title, foreign.ref)).toBe('')
  const named = (text: string, implicit?: unknown[]) => answerSources(text, implicit, choices.selections)
  const bound = (text: string, present = current) => bindKnowledgeCitations(named(text) ?? [], present, choices.selections)

  expect(named('Reported [4]. Measured [3, 4].\n- Again [3][4]')).toEqual([4, 3])
  expect(bound('Reported [4]. Measured [3].')).toEqual([{ ref: b.ref }, { ref: a.ref }])
  expect(named('All of [1]–[4], not [3]-[999999]')).toEqual([1, 2, 3, 4, 999999])
  // Withdrawn and invented numbers reach the binding and come back empty, as from a listed source.
  expect(bound('Withdrawn [2], invented [57].')).toEqual([{}, {}])
  expect(bound('Withdrawn [2], invented [57].')).toEqual(bindKnowledgeCitations([2, 57], current, choices.selections))
  // Access lost after the number was issued.
  expect(bound('Both [3] [4].', current.filter(source => source !== choices.selections[2]))).toEqual([{}, { ref: b.ref }])
  expect(named('Code `rows[3]`, [3](https://example.com), ![4](x.png), [x], [0]\n```\n[4]\n```')).toBeUndefined()
  expect(named('No number.', ['Exact title'])).toEqual(['Exact title'])
  // A list beside the text adds only what the text does not name, and never twice.
  expect(named('Reported [4].', [4, 3, 'https://example.com/report', 'Exact title'])).toEqual([4, 3, 'https://example.com/report', 'Exact title'])
  // Nothing was numbered in this turn, so a bracket is ordinary text.
  expect(answerSources('Own footnote [1].', undefined, createCitationChoices().selections)).toBeUndefined()
})

it.each([
  ['a tilde fence', '~~~js\na[1]\n~~~\nText [2]', [2]],
  ['a fence inside a longer fence', '````\n```\n[1]\n```\n````\nText [2]', [2]],
  ['a fence in a list', '- ```sh\n  a[1]\n  ```\n- [2]', [2]],
  ['nested or wrapped inline code', '``a`[1]`` and `x\n[1]` and [2]', [2]],
  ['an HTML code tag', '<code>a[1]</code> <pre>b[1]</pre> [2]', [2]],
  ['a defined link', '[Text][1] and [2]\n\n[1]: https://example.com', [2]],
  ['a query parameter', 'https://example.com/?a[1]=2 and [2]', [2]],
  ['a year', 'Revenue [2024], from [2019]–[2024], and [2]', [2]],
])('does not take a source from %s', (_, text, expected) => {
  expect(answerSources(text, undefined, [undefined, undefined, undefined, undefined])).toEqual(expected)
})

it.each([
  ['inline code with three ticks at the start of a line', '```npm test``` shows [1]. Then [2].', [1, 2]],
  ['a bracketed phrase without a link definition', '[open it in the original][1] and [2]', [1, 2]],
  ['a year that is an issued number', 'See [1950].', [1950]],
])('keeps a source after %s', (_, text, expected) => {
  expect(answerSources(text, undefined, new Array(2000).fill(undefined))).toEqual(expected)
})

it('hands the ID of a stored entry to unit_id and leaves every other field alone', () => {
  const ref = 'atomic_unit:d716580e-27e2-5a6a-a768-ca91fee67933'
  expect(createRecordHandles(() => undefined).resolve({ unit_id: ref, record_ref: ref, external_id: ref, user_quote: ref, board_id: 'custom_board:x' }))
    .toEqual({ unit_id: ref.slice(12), record_ref: ref, external_id: ref, user_quote: ref, board_id: 'custom_board:x' })
})

it('reserves a withdrawn file sign and number, restoring only the exact authorized version in the new run', () => {
  const active = { tenantId: 'tenant', actorId: 'actor', runId: 'now' }
  const sources = ['asset:closed', 'asset:shown'].map(id => ({
    title: id, entity_id: id, kind: 'asset', entity_type: 'asset', tool: 'workspace_read' as const,
    purpose: 'result' as const, evidence_ids: [id],
  }))
  const first = createCitationChoices()
  for (const source of sources) first.headings(sources)(source.title, source.entity_id)
  const documents = sources.map((source, i) => ({ ref: 'datei_' + (i + 1), assetRef: source.entity_id,
    assetVersionId: 'version' + i, ...active, runId: 'before' }))
  const signs = first.checkpoint('before', { documentReferences: new Map(documents.map(doc => [doc.ref, doc])) } as never)
  const files = [{ assetId: 'shown', versionId: 'version1', currentVersionId: 'version1' }]
  const second = createCitationChoices(null, [], 'own', { signs: [signs], earlier: files })
  const store = { currentTurnWorkspaceSources: [] } as unknown as Parameters<typeof second.restore>[0]
  second.restore(store, active)
  expect([...store.documentReferences!.values()]).toEqual([{ ...documents[1], runId: active.runId }])
  expect(store.documentReferenceSequence).toBe(2)
  expect(bindKnowledgeCitations([1, 2], store.currentTurnWorkspaceSources, second.selections)).toEqual([{}, { ref: 'asset:shown' }])
  second.withdrawFiles(store, files)
  expect(store.documentReferences?.size).toBe(0)
  expect(bindKnowledgeCitations([2], store.currentTurnWorkspaceSources, second.selections)).toEqual([{}])
})
